import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type * as NodeSqlite from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { ClockPort } from '../../src/core/clock.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import type { ProviderPort } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import {
  registerDesktopIpcHandlers,
  type DesktopHookActions,
  type DesktopHostActions,
  type IpcMainLike,
  type IpcTargetWebContents,
} from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import type { HardwareMonitor } from '../../src/host/ipc/hardware.js';
import { createRuntimeUsageHostActions } from '../../src/host/runtime/usage-host-actions.js';

export interface HarnessResult {
  cleanup(): void;
  cleanupAsync(): Promise<void>;
  invoke<T>(
    channel: string,
    arg?: unknown,
    overrideEvent?: Partial<IpcInvokeEventLike>,
  ): Promise<IpcEnvelope<T>>;
  sentEvents: Array<{ channel: string; payload: unknown }>;
  runtime: ReturnType<typeof createTestHostRuntime>;
  mainEvent: IpcInvokeEventLike;
  addWindow(id: number): { webContents: IpcTargetWebContents; sentEvents: HarnessResult['sentEvents'] };
  cleanupWindow(id: number): void;
  refreshHardwareVisibility(): void;
  disposeRouter(): void;
}

export type WorkbenchHarnessActions = Pick<
  DesktopHostActions,
  | 'startWorkbenchDrag'
  | 'workbenchLayout'
  | 'dragStagingDir'
  | 'stageWorkbenchDragFile'
  | 'releaseWorkbenchDragFile'
  | 'trashPath'
  | 'onWorkbenchFileRenamed'
  | 'revealInFolder'
  | 'openExternalPath'
  | 'registerMediaFile'
  | 'registerInlineMediaFile'
  | 'serveHtmlForBrowser'
>;

export function createIpcTestHarness(options?: {
  clock?: ClockPort;
  providerPort?: ProviderPort;
  withModelCapability?: boolean;
  hardware?: HardwareMonitor;
  approveNetwork?: boolean;
  hooks?: (runtime: HarnessResult['runtime']) => DesktopHookActions;
  app?: Partial<Pick<
    DesktopHostActions,
    | 'getAppInfo' | 'pickDirectory' | 'pickWallpaperVideo'
    | 'copyText' | 'copyImage' | 'openExternal' | 'pickAttachmentFiles' | 'savePastedImage'
    | 'getSettings' | 'updateSettings' | 'listAvailableShells'
    | 'grantMicrophone' | 'revokeMicrophone' | 'pickMemoryImportFile'
  >>;
  grantMicrophone?: DesktopHostActions['grantMicrophone'];
  revokeMicrophone?: DesktopHostActions['revokeMicrophone'];
  updater?: DesktopHostActions['updater'];
  withoutServiceBindings?: boolean;
  useRuntimePathPolicy?: boolean;
  onSessionListChanged?: () => void;
  workbench?: WorkbenchHarnessActions | ((ctx: { storageDir: string }) => WorkbenchHarnessActions);
}): HarnessResult {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-ipc-'));
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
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
  const authorizedWindows = [webContents];

  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };

  const networkApproved = options?.approveNetwork ?? false;
  const runtime = createTestHostRuntime({
    kind: 'desktop',
    explicitDataDir: dataDir,
    clock: options?.clock,
    providerPort: options?.providerPort,
    fetchImpl: options?.withModelCapability
      ? async () =>
          new Response(
            JSON.stringify({
              object: 'list',
              data: [
                {
                  id: 'deepseek-flash',
                  object: 'model',
                  owned_by: 'deepseek',
                  context_window: 1048576,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
      : undefined,
    networkApprover:
      options?.approveNetwork === undefined
        ? undefined
        : async () => ({
            approved: networkApproved,
            reason: networkApproved ? undefined : '测试环境明确拒绝外部联网',
          }),
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(`enc:${t}`, 'utf8'),
      decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
    },
  });

  const workbenchActions =
    typeof options?.workbench === 'function'
      ? options.workbench({ storageDir: runtime.layout.storageDir })
      : options?.workbench;

  const service = options?.withoutServiceBindings
    ? new SessionService({ storage: runtime.storage })
    : runtime.service;
  const router = registerDesktopIpcHandlers({
    ipcMain,
    service,
    team: runtime.teamIpc,
    mcp: runtime.mcpManager,
    hardware: options?.hardware,
    hooks: options?.hooks?.(runtime),
    grantMicrophone: options?.grantMicrophone,
    revokeMicrophone: options?.revokeMicrophone,
    getWindowWebContents: () => authorizedWindows.length === 1 ? webContents : authorizedWindows,
    allowedOriginConfig: { rendererHtmlPath },
    onSessionListChanged: options?.onSessionListChanged,
    hostActions: {
      ...workbenchActions,
      updater: options?.updater,
      pathPolicy: options?.useRuntimePathPolicy ? runtime.pathPolicy : undefined,
      getPathPolicy: options?.useRuntimePathPolicy ? () => runtime.getPathPolicy() : undefined,
      sessionPathPermissions: options?.withoutServiceBindings ? undefined : runtime,
      timeTravel: options?.withoutServiceBindings ? undefined : runtime,
      sessionWorktree: options?.withoutServiceBindings ? undefined : runtime,
      runEcosystemDoctor: (sessionId) => runtime.runEcosystemDoctor(sessionId),
      ...createRuntimeUsageHostActions(runtime),
      getAppInfo: () => runtime.getAppInfo(),
      pickDirectory: async () => ({ canceled: true, path: null }),
      pickWallpaperVideo: async () => ({ canceled: true, token: null }),
      getSettings: () => runtime.getSettings(),
      hasFirecrawlKey: () => runtime.hasFirecrawlKey(),
      setFirecrawlKey: (key) => runtime.setFirecrawlKey(key),
      updateSettings: (patch) => {
        const saved = runtime.updateSettings(patch);
        if (patch.showHardwareStatusBar !== undefined) options?.hardware?.setEnabled(saved.showHardwareStatusBar);
        return saved;
      },
      getExtraRoots: () => runtime.getSettings().extraRoots ?? [],
      listAvailableShells: () => runtime.listAvailableShells(),
      listModelMetadata: (providerId) =>
        runtime.listModelMetadata(providerId),
      refreshProviderModels: (providerId) =>
        runtime.refreshProviderModels(providerId),
      testProviderConnection: (input) =>
        runtime.testProviderConnection(input),
      probeProviderProtocols: (input) =>
        runtime.probeProviderProtocols(input),
      getPendingApprovals: (sessionId) =>
        runtime.getPendingApprovals(sessionId),
      copyText: (text) => runtime.copyText(text),
      copyImage: async () => undefined,
      openExternal: () => undefined,
      pickAttachmentFiles: async () => ({ canceled: true, paths: [] }),
      savePastedImage: async () => ({ path: null, error: '测试环境不落盘' }),
      ...options?.app,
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
    runtime,
    sentEvents,
    mainEvent,
    addWindow(id) {
      const events: typeof sentEvents = [];
      const peer: IpcTargetWebContents = {
        ...webContents,
        id,
        send(channel, payload) {
          events.push({ channel, payload });
        },
      };
      authorizedWindows.push(peer);
      return { webContents: peer, sentEvents: events };
    },
    cleanupWindow: router.cleanupWebContentsSubscriptions,
    refreshHardwareVisibility: router.refreshHardwareVisibility,
    disposeRouter: () => router.dispose(),
    async invoke<T>(
      channel: string,
      arg?: unknown,
      overrideEvent?: Partial<IpcInvokeEventLike>,
    ): Promise<IpcEnvelope<T>> {
      const fn = handlers.get(channel);
      assert.ok(fn, `未注册 IPC 通道：${channel}`);
      return (await fn(
        {
          sender: overrideEvent?.sender ?? mainEvent.sender,
          senderFrame:
            overrideEvent && 'senderFrame' in overrideEvent
              ? (overrideEvent.senderFrame ?? null)
              : mainEvent.senderFrame,
        },
        arg,
      )) as IpcEnvelope<T>;
    },
    cleanup() {
      router.dispose();
      runtime.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
    async cleanupAsync() {
      if (router.disposeAsync) {
        await router.disposeAsync();
      } else {
        router.dispose();
      }
      runtime.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

/** 建一个挂在本 harness 默认工作区的协调会话（团队只能挂在 kind=main 上）。 */
export async function createCoordinatorSession(h: HarnessResult, title = '协调会话') {
  const res = await h.invoke<{ id: string; kind: string }>(IPC_CHANNELS.SESSION_CREATE, {
    workspaceRoot: h.runtime.layout.defaultWorkspaceDir,
    title,
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  if (!res.ok) throw new Error('expected ok');
  return res.data;
}

/**
 * 轮询等一个事实成立（团队唤醒是 fire-and-forget，断言状态必须等它落定）。
 */
export async function waitFor(predicate: () => boolean, message: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(message);
}

export const sqliteModule = createRequire(import.meta.url)('node:sqlite') as typeof NodeSqlite;

export function observeStoredDrafts(h: HarnessResult) {
  const db = new sqliteModule.DatabaseSync(path.join(h.runtime.layout.storageDir, 'jiushililu.db'), { readOnly: true });
  const session = db.prepare('SELECT draft_text AS text, draft_updated_at AS updatedAt FROM sessions WHERE id = ?');
  const state = db.prepare('SELECT value_json AS value FROM app_state WHERE key = ?');
  const version = db.prepare('PRAGMA data_version');
  return {
    read(sessionId: string) {
      const draft = session.get(sessionId);
      assert.ok(draft, '隔离数据库须包含目标会话');
      const raw = state.get(`session_draft_attachments:${sessionId}`)?.value;
      const attachments: unknown = typeof raw === 'string' ? JSON.parse(raw) : null;
      return { text: draft.text, updatedAt: draft.updatedAt, attachments: attachments ?? [] };
    },
    version() {
      const value = version.get()?.data_version;
      assert.equal(typeof value, 'number');
      return value;
    },
    close: () => db.close(),
  };
}

export function seedBtwBranch(service: HarnessResult['runtime']['service'], input: Parameters<HarnessResult['runtime']['service']['createSideSession']>[0]) {
  const side = service.createSideSession({ question: '隔离验收支线', ...input });
  service.saveDraft({ sessionId: side.id, text: '' });
  return service.getSession(side.id)!;
}

export function seedSessionDeletion(h: HarnessResult) {
  const { layout, service, storage } = h.runtime;
  const project = service.createProject({ name: '删除验收项目', rootPath: layout.defaultWorkspaceDir });
  const main = service.createSession({ title: '待删除主会话', projectId: project.id, workspaceRoot: project.rootPath });
  const side = seedBtwBranch(service, { parentSessionId: main.id, title: '原父会话下的侧会话' });
  const other = service.createSession({ title: '同项目另一主会话', projectId: project.id, workspaceRoot: project.rootPath });
  const otherSide = seedBtwBranch(service, { parentSessionId: other.id, title: '另一主会话下的侧会话' });
  const sessions = [main, side, other, otherSide];
  for (const session of sessions) {
    const turn = storage.createTurn({
      id: `turn-${session.id}`, sessionId: session.id, providerId: 'isolated', modelId: 'delete-test',
    });
    storage.upsertMessage({
      id: `msg-${session.id}`, sessionId: session.id, turnId: turn.id,
      role: 'assistant', content: `${session.title}的历史回复`, status: 'completed',
    });
    const now = new Date().toISOString();
    storage.updateTurn(turn.id, { status: 'completed', endedAt: now });
    const callId = `call-${session.id}`;
    storage.recordApprovalAudit({
      id: `audit-${session.id}`, approvalId: `approval-${session.id}`, sessionId: session.id,
      turnId: turn.id, callId, toolName: 'read_file', actionType: 'read', actionDigest: 'isolated',
      normalizedPath: null, summary: '隔离历史审批', decision: 'approved', decidedByProcessId: 'fixture',
      reason: '测试预置', auditOnly: true, requestedAt: now, decidedAt: now,
    });
    storage.upsertUsageRecord({
      id: `usage-${session.id}`, callId, sessionId: session.id, turnId: turn.id,
      role: 'main', providerId: 'isolated', modelId: 'delete-test', status: 'completed',
      inputTokens: 8, uncachedInputTokens: 8, outputTokens: 2, totalTokens: 10,
      cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, cacheInclusion: 'inclusive',
      outputDurationMs: 10, totalDurationMs: 20, contextInputTokens: 8,
      contextWindowTokens: 100, createdAt: now,
    });
    service.saveDraft({
      sessionId: session.id, text: `${session.title}的草稿`,
      attachments: [{ path: `${session.id}-draft.txt`, kind: 'text' }],
    });
  }
  return { project, sessions };
}

export function observeSessionDeletion(h: HarnessResult) {
  const db = new sqliteModule.DatabaseSync(path.join(h.runtime.layout.storageDir, 'jiushililu.db'), { readOnly: true });
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?');
  const attachments = db.prepare('SELECT value_json FROM app_state WHERE key = ?');
  const turns = db.prepare('SELECT * FROM turns WHERE session_id = ? ORDER BY id');
  const messages = db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY id');
  const approvals = db.prepare('SELECT * FROM approval_audits WHERE session_id = ? ORDER BY id');
  const usage = db.prepare('SELECT * FROM usage_records WHERE session_id = ? ORDER BY id');
  const version = db.prepare('PRAGMA data_version');
  return {
    read(sessionId: string) {
      const row = session.get(sessionId);
      const raw = attachments.get(`session_draft_attachments:${sessionId}`)?.value_json;
      const draftAttachments: unknown = typeof raw === 'string' ? JSON.parse(raw) : null;
      return {
        session: row ? { ...row } : null,
        draftAttachments,
        history: { turns: turns.all(sessionId), messages: messages.all(sessionId), approvals: approvals.all(sessionId), usage: usage.all(sessionId) },
      };
    },
    version() {
      const value = version.get()?.data_version;
      assert.equal(typeof value, 'number');
      return value;
    },
    foreignKeyViolations: () => db.prepare('PRAGMA foreign_key_check').all(),
    close: () => db.close(),
  };
}
