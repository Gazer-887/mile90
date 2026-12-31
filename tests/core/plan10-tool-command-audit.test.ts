import type * as ReactModule from 'react';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, expect, test, vi } from 'vitest';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { isDestructiveShrink, judgeSmartWrite } from '../../src/core/security/smart-approval.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { BUILTIN_COMMAND_METADATA } from '../../src/shared/builtin-commands.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

type HookFn = (...args: never[]) => unknown;
const HOOK_KEY = Symbol.for('jsll.plan10.localHooks');
const readLocalHooks = () => (globalThis as Record<symbol, Record<string, HookFn> | undefined>)[HOOK_KEY];

const shortcutCapture = vi.hoisted(() => ({
  calls: [] as Array<{ blocked: boolean; workspace: boolean; actions: Record<string, () => void> }>,
}));

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const delegate = (name: string, fallback: HookFn, args: unknown[]) => {
    const rt = readLocalHooks();
    return rt && typeof rt[name] === 'function' ? rt[name]!(...args as never[]) : fallback(...args as never[]);
  };
  const hooks: Record<string, HookFn> = {
    useState: (init) => delegate('useState', actual.useState as unknown as HookFn, [init]),
    useRef: (init) => delegate('useRef', actual.useRef as unknown as HookFn, [init]),
    useCallback: (fn, deps) => delegate('useCallback', actual.useCallback as unknown as HookFn, [fn, deps]),
    useMemo: (fn, deps) => delegate('useMemo', actual.useMemo as unknown as HookFn, [fn, deps]),
    useEffect: (run, deps) => delegate('useEffect', actual.useEffect as unknown as HookFn, [run, deps]),
    useLayoutEffect: (run, deps) => delegate('useLayoutEffect', actual.useLayoutEffect as unknown as HookFn, [run, deps]),
    useId: () => delegate('useId', actual.useId as unknown as HookFn, []),
    useSyncExternalStore: (sub, get, getServer) => {
      const rt = readLocalHooks();
      return rt && rt.useSyncExternalStore
        ? rt.useSyncExternalStore(sub as never, get as never)
        : actual.useSyncExternalStore(sub as never, get as never, getServer as never);
    },
  };
  const base = (actual as { default?: Record<string, unknown> }).default ?? actual;
  return { ...actual, ...hooks, default: { ...base, ...hooks } };
});

vi.mock('@renderer/services/shortcut-engine', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    usesMacShortcuts: () => false,
    useShortcutEngine: (state: { blocked: boolean; workspace: boolean; actions: Record<string, () => void> }) => {
      shortcutCapture.calls.push(state);
    },
  };
});

interface LocalComposerHook {
  executeSlashAction: (actionId: string, args: string, target: 'active' | 'new') => Promise<boolean>;
}
interface LocalPaletteEntry { id: string; detail?: string | null; run: () => unknown }

// 变量说明符交由 vitest/vite-node 动态解析 renderer 模块，避免把 renderer 文件拉入 tsconfig.node.json 项目清单。
async function loadPlan10Hooks() {
  const composerPath = '../../src/renderer/src/hooks/useComposerCommands';
  const palettePath = '../../src/renderer/src/hooks/useDesktopCommands';
  const composerMod = await import(composerPath) as { useComposerCommands: (...args: unknown[]) => LocalComposerHook };
  const paletteMod = await import(palettePath) as { useDesktopCommands: (...args: unknown[]) => { entries: LocalPaletteEntry[] } };
  return { useComposerCommands: composerMod.useComposerCommands, useDesktopCommands: paletteMod.useDesktopCommands };
}

function renderSingleHook<T>(fn: () => T): T {
  const local: Record<string, HookFn> = {
    useState: (init) => [typeof init === 'function' ? (init as () => unknown)() : init, () => undefined],
    useRef: (init) => ({ current: init }),
    useCallback: (cb) => cb,
    useMemo: (cb) => (cb as () => unknown)(),
    useEffect: () => undefined,
    useLayoutEffect: () => undefined,
    useId: () => ':plan10:',
    useSyncExternalStore: (_sub, get) => (get as () => unknown)(),
  };
  (globalThis as Record<symbol, Record<string, HookFn> | undefined>)[HOOK_KEY] = local;
  try {
    return fn();
  } finally {
    delete (globalThis as Record<symbol, Record<string, HookFn> | undefined>)[HOOK_KEY];
  }
}

afterAll(() => { disposeWin32HandleWorker(); });
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[HOOK_KEY];
  vi.unstubAllGlobals();
  shortcutCapture.calls.length = 0;
});

test('斜杠命令全部落到处理分支，Ctrl+K 共享动作及独立入口按职责覆盖', () => {
  const hook = (name: string) => readFileSync('src/renderer/src/hooks/' + name + '.ts', 'utf8');
  const handlers = hook('useComposerCommands').split('switch (actionId)')[1]!;
  const palette = hook('useDesktopCommands');
  const commands = new Map(BUILTIN_COMMAND_METADATA.map(({ command, actionId }) => [command, actionId]));
  expect(commands.size).toBe(BUILTIN_COMMAND_METADATA.length);
  expect(new Set([...handlers.matchAll(/case '(\w+)':/g)].map((m) => m[1]))).toEqual(new Set(commands.values()));
  const shared = [...palette.matchAll(/slash\('(\w+)'\)/g)].map((m) => m[1]);
  expect(shared.sort()).toEqual(['btw', 'plan', 'goal', 'team', 'model', 'compact'].map((k) => commands.get(k)).sort());
  for (const name of ['clear', 'plan', 'goal', 'model', 'btw', 'team']) expect(palette).toContain("'/" + name + "'");
  for (const marker of ['agents-skills', 'agents-mcp', 'handleOpenCodeReview', "['help',", "['guide',", 'onOpenHelpDrawer(mode)']) {
    expect(palette).toContain(marker);
  }
  expect([...commands.keys()].filter((k) => !shared.includes(commands.get(k)!))).toEqual(
    ['clear', 'skills', 'mcp', 'commands', 'review', 'help', 'guide', 'ext']);
});

test('工具入口核验越界、并发保护、占位哈希、原子多段与追加', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock });
  try {
    const service = new SessionService({
      storage, clock, approvalPort: { requestApproval: async (req) => ({
        approvalId: req.id, sessionId: req.sessionId, actionDigest: req.action.actionDigest,
        decision: 'approved', decidedByProcessId: 'fixture', reason: 'test', decidedAt: clock.nowIso(),
      }) },
    });
    const sessionId = service.createSession({ title: '工具', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' }).id;
    const turnId = storage.createTurn({ id: 'turn_audit', sessionId, providerId: 'deepseek', modelId: 'deepseek-chat' }).id;
    const executor = createToolExecutor({ service, clock, policy: { storageDir: ctx.dataDir } });
    const file = join(ctx.workspaceDir, 'audit.txt');
    const disk = () => readFileSync(file, 'utf8');
    let count = 0;
    const run = (tool: string, args: Record<string, unknown>) =>
      executor.executeTool(tool, { path: 'audit.txt', ...args }, { sessionId, turnId, callId: 'c' + ++count });
    writeFileSync(file, 'alpha beta');
    const beyond = await run('read_file', { offsetLine: 99 });
    expect(beyond, JSON.stringify(beyond)).toMatchObject({ ok: true, eof: true, nextOffsetLine: null, returnedLines: 0 });
    const edit = (hash: string, oldText: string, newText: string) =>
      run('edit_file', { expectedHash: hash.repeat(64), oldText, newText });
    await expect(edit('a', 'alpha', 'first')).rejects.toMatchObject({ code: 'APPROVAL_MISMATCH' });
    expect(disk()).toBe('alpha beta');
    expect(await edit('0', 'alpha', 'first')).toMatchObject({ ok: true });
    expect(await edit('f', 'beta', 'second')).toMatchObject({ ok: true });
    const patches = [{ oldText: 'first', newText: '1' }, { oldText: 'missing', newText: '2' }];
    expect(await run('edit_file', { patches })).toMatchObject({ ok: false });
    expect(disk()).toBe('first second');
    patches[1]!.oldText = 'second';
    expect(await run('edit_file', { patches })).toMatchObject({ ok: true, replacements: 2 });
    expect(disk()).toBe('1 2');
    expect(await run('write_file', { mode: 'append', content: ' 3' })).toMatchObject({ ok: true });
    expect(disk()).toBe('1 2 3');
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('智能审批只对已有非空文件清空升级', () => {
  const policy = { maxFileBytes: 4096, maxEditsPerTurn: 4 };
  const candidate = { canonicalRealPath: 'audit.txt', isProtectedPath: false, isCrossWorkspace: false,
    currentSizeBytes: 3, newSizeBytes: 0, turnEditCount: 0 };
  expect(isDestructiveShrink(3, 0)).toBe(true);
  expect(judgeSmartWrite(candidate, policy).verdict).toBe('escalate');
  expect(judgeSmartWrite({ ...candidate, newSizeBytes: 3 }, policy).verdict).toBe('approve');
});

test('真实 hook 入口验证 14 个斜杠动作分发与 Ctrl+K 回调共享/分工一致', async () => {
  const ctx = createIsolatedTestContext('jsll-plan10-hooks-');
  const bridge = {
    listSessions: vi.fn(async () => []),
    setWorkMode: vi.fn(async (input: { sessionId: string; mode: string }) => ({ id: input.sessionId, workMode: input.mode })),
    setSessionGoal: vi.fn(async () => null),
    sessionCompact: vi.fn(async () => ({ compacted: true, droppedCount: 2 })),
    teamGetBySession: vi.fn(async () => ({ id: 'team-1', archivedAt: null })),
    createSideSession: vi.fn(async () => ({ id: 'side-1' })),
    send: vi.fn(async () => ({ id: 'msg-1' })),
    ensureSessionEvents: vi.fn(async () => undefined),
  };
  vi.stubGlobal('window', { jiushililu: bridge });

  const settings = structuredClone(DEFAULT_HOST_APP_SETTINGS);
  const handleOpenSettings = vi.fn();
  const handleNewSession = vi.fn();
  const handleOpenTeamBoard = vi.fn();
  const handleOpenCodeReview = vi.fn();
  const handleOpenExternalCli = vi.fn();
  const openBtw = vi.fn();
  const onOpenHelpDrawer = vi.fn();
  const openModelPicker = vi.fn();
  const toastShow = vi.fn();

  const activeSession = {
    id: 'sess-1', kind: 'main', status: 'idle', workMode: 'chat', permissionMode: 'ask',
    workspaceRoot: ctx.workspaceDir, projectId: null, routeGroupId: null, title: '命令', updatedAt: new Date().toISOString(),
  };
  const activeDetail = { session: activeSession, goal: null, orchestrator: null, usage: null };
  const windowState = {
    settings, mainStage: 'workspace', settingsOpen: false, mainCrashDiagnostics: null,
    workbenchOpen: false, workbenchFullscreen: false,
    setLeftCollapsed: vi.fn(), setLeftOverlayOpen: vi.fn(), setFindOpen: vi.fn(),
  };
  const windowActions = { handleUpdateSettings: vi.fn(async () => undefined), handleOpenSettings };
  const sessionState = {
    setHostError: vi.fn(), activeProjectId: null, setSessions: vi.fn(), activeDetail,
    activeDetailRef: { current: activeDetail }, toast: { show: toastShow },
    activeSessionIdRef: { current: activeSession.id }, applyDetailFor: vi.fn(), appMountedRef: { current: true },
    activeWorkspaceRoot: ctx.workspaceDir, activeSessionId: activeSession.id, sessions: [], projects: [],
  };
  const modelState = {
    providers: [{ id: 'p1', name: 'P1', hasApiKey: true, defaultModelId: 'm1', models: ['m1'], baseUrl: 'https://api.example.com' }],
    modelMetadata: [], selectedProviderId: 'p1', setSelectedProviderId: vi.fn(),
    selectedModelId: 'm1', setSelectedModelId: vi.fn(), reasoningEffort: null, setReasoningEffort: vi.fn(),
    modelReference: null, setNewSessionPermission: vi.fn(), setNewSessionWorkMode: vi.fn(),
    newSessionGoalEnabled: false, setNewSessionGoalEnabled: vi.fn(), handleNewSessionGoalEnabledChange: vi.fn(),
    newSessionRouteGroupId: null, setNewSessionRouteGroupId: vi.fn(),
    composerHandleRef: { current: { openModelPicker, openTeamPicker: vi.fn() } }, newSessionComposerHandleRef: { current: null },
  };
  const collaboration = {
    teamSnapshot: { team: null }, collaborationDrafts: {}, setCollaborationDraft: vi.fn(),
    selectSessionCollaboration: vi.fn(),
  };
  const organization = { handleNewSession, handleSelectSession: vi.fn() };
  const workbench = {
    handleOpenTeamBoard, handleOpenCodeReview, handleOpenExternalCli, openBtw,
    handleOpenWorkbench: vi.fn(), handleCloseWorkbench: vi.fn(), handleOpenWorkbenchFile: vi.fn(),
  };

  const { useComposerCommands, useDesktopCommands } = await loadPlan10Hooks();
  try {
    const composer = renderSingleHook(() => useComposerCommands(
      windowState as never, sessionState as never, modelState as never, collaboration as never,
      windowActions as never, organization as never, workbench as never, onOpenHelpDrawer,
    ));

    const scenarios: Record<string, { args: string; verify: () => void }> = {
      toggle_plan: { args: '', verify: () => expect(bridge.setWorkMode).toHaveBeenCalledWith({ sessionId: 'sess-1', mode: 'plan' }) },
      set_goal: { args: 'clear', verify: () => expect(bridge.setSessionGoal).toHaveBeenCalledWith({ sessionId: 'sess-1', objective: null }) },
      compact_session: {
        args: '',
        verify: () => {
          expect(bridge.sessionCompact).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1' }));
          expect(toastShow).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success' }));
        },
      },
      open_btw: {
        args: '旁路问题',
        verify: () => {
          expect(bridge.createSideSession).toHaveBeenCalled();
          expect(openBtw).toHaveBeenCalledWith('sess-1', 'side-1');
          expect(bridge.send).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'side-1', text: '旁路问题' }));
        },
      },
      open_team: {
        args: '',
        verify: () => {
          expect(bridge.teamGetBySession).toHaveBeenCalledWith('sess-1');
          expect(handleOpenTeamBoard).toHaveBeenCalledTimes(1);
        },
      },
      open_model_picker: { args: '', verify: () => expect(openModelPicker).toHaveBeenCalledTimes(1) },
      new_session: { args: '', verify: () => expect(handleNewSession).toHaveBeenCalledTimes(1) },
      open_skills: { args: '', verify: () => expect(handleOpenSettings).toHaveBeenCalledWith('agents-skills') },
      open_mcp: { args: '', verify: () => expect(handleOpenSettings).toHaveBeenCalledWith('agents-mcp') },
      open_commands: { args: '', verify: () => expect(handleOpenSettings).toHaveBeenCalledWith('agents-commands') },
      open_review: { args: '', verify: () => expect(handleOpenCodeReview).toHaveBeenCalledWith(null) },
      open_help: { args: '', verify: () => expect(onOpenHelpDrawer).toHaveBeenCalledWith('help') },
      open_guide: { args: '', verify: () => expect(onOpenHelpDrawer).toHaveBeenCalledWith('guide') },
      open_external_cli: { args: '', verify: () => expect(handleOpenExternalCli).toHaveBeenCalledTimes(1) },
    };
    expect(new Set(BUILTIN_COMMAND_METADATA.map((m) => m.actionId))).toEqual(new Set(Object.keys(scenarios)));

    for (const { actionId } of BUILTIN_COMMAND_METADATA) {
      vi.clearAllMocks();
      const scenario = scenarios[actionId]!;
      expect(await composer.executeSlashAction(actionId, scenario.args, 'active')).toBe(true);
      scenario.verify();
    }
    vi.clearAllMocks();
    expect(await composer.executeSlashAction('nonexistent_action' as never, '', 'active')).toBe(false);

    const palette = renderSingleHook(() => useDesktopCommands({
      surface: 'palette', setSurface: vi.fn(), windowState, windowActions, sessionState,
      organization, workbench, composer, modelState, collaboration, onOpenHelpDrawer, resolvedBaseTheme: 'light',
    } as never));

    const shortcutCall = shortcutCapture.calls.at(-1);
    expect(shortcutCall).toBeDefined();
    expect(shortcutCall!.blocked).toBe(true);
    expect(Object.keys(shortcutCall!.actions).length).toBeGreaterThan(5);

    const byDetail = (detail: string) => palette.entries.find((entry) => entry.detail === detail);
    const byId = (id: string) => palette.entries.find((entry) => entry.id === id);

    vi.clearAllMocks();
    await byDetail('/clear')!.run();
    expect(handleNewSession).toHaveBeenCalledTimes(1);
    await composer.executeSlashAction('new_session', '', 'active');
    expect(handleNewSession).toHaveBeenCalledTimes(2);

    vi.clearAllMocks();
    await byDetail('/plan')!.run();
    expect(bridge.setWorkMode).toHaveBeenCalledWith({ sessionId: 'sess-1', mode: 'plan' });

    vi.clearAllMocks();
    await byDetail('/model')!.run();
    expect(openModelPicker).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    await byDetail('/team')!.run();
    expect(handleOpenTeamBoard).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    await byId('slash:compact')!.run();
    expect(bridge.sessionCompact).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-1' }));

    vi.clearAllMocks();
    await byId('slash:help')!.run();
    expect(onOpenHelpDrawer).toHaveBeenCalledWith('help');
    vi.clearAllMocks();
    await byId('slash:guide')!.run();
    expect(onOpenHelpDrawer).toHaveBeenCalledWith('guide');

    vi.clearAllMocks();
    await byId('action:code-review')!.run();
    expect(handleOpenCodeReview).toHaveBeenCalledTimes(1);
    vi.clearAllMocks();
    await composer.executeSlashAction('open_review', '', 'active');
    expect(handleOpenCodeReview).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    await byId('settings:agents-skills')!.run();
    expect(handleOpenSettings).toHaveBeenCalledWith('agents-skills');
    await byId('settings:agents-mcp')!.run();
    expect(handleOpenSettings).toHaveBeenCalledWith('agents-mcp');

    await expect(byDetail('/btw')!.run()).rejects.toThrow();
    expect(bridge.createSideSession).not.toHaveBeenCalled();

    vi.clearAllMocks();
    shortcutCall!.actions['session.togglePlan']!();
    await vi.waitFor(() => expect(bridge.setWorkMode).toHaveBeenCalledWith({ sessionId: 'sess-1', mode: 'plan' }));

    renderSingleHook(() => useDesktopCommands({
      surface: null, setSurface: vi.fn(), windowState, windowActions, sessionState,
      organization, workbench, composer, modelState, collaboration, onOpenHelpDrawer, resolvedBaseTheme: 'light',
    } as never));
    expect(shortcutCapture.calls.at(-1)!.blocked).toBe(false);
    expect(palette.entries.length).toBeGreaterThan(0);
  } finally {
    ctx.cleanup();
  }
});

test('isDestructiveShrink 经真实 write_file 走 ExecutionGate 升级，拒绝时磁盘原样保留', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock });
  const seen: ApprovalRequest[] = [];
  let decision: 'approved' | 'denied' = 'approved';
  try {
    const service = new SessionService({
      storage, clock, approvalPort: {
        async requestApproval(req: ApprovalRequest) {
          seen.push(req);
          return {
            approvalId: req.id, sessionId: req.sessionId, actionDigest: req.action.actionDigest,
            decision, decidedByProcessId: 'fixture', reason: 'test', decidedAt: clock.nowIso(),
          };
        },
      },
    });
    const sessionId = service.createSession({ title: '收缩闸', workspaceRoot: ctx.workspaceDir, permissionMode: 'smart' }).id;
    const executor = createToolExecutor({
      service, clock, policy: { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath },
    });
    let seq = 0;
    const write = async (path: string, content: string) => {
      const turnId = storage.createTurn({ id: 'turn_shrink_' + (++seq), sessionId, providerId: 'deepseek', modelId: 'deepseek-chat' }).id;
      return executor.executeTool('write_file', { path, content }, { sessionId, turnId, callId: 'call_shrink_' + seq });
    };
    const disk = (rel: string) => readFileSync(join(ctx.workspaceDir, rel), 'utf8');

    const smallFile = 'small.txt';
    writeFileSync(join(ctx.workspaceDir, smallFile), '原始内容长度一般般');
    const okNormal = await write(smallFile, '正常改写后的文本内容保持不变量级') as { ok: boolean; autoApproved?: boolean };
    expect(okNormal).toMatchObject({ ok: true, autoApproved: true });
    expect(disk(smallFile)).toBe('正常改写后的文本内容保持不变量级');
    expect(seen).toHaveLength(0);

    await write(smallFile, '');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.summary).toContain('清空或大幅缩减');
    expect(disk(smallFile)).toBe('');

    const bigFile = 'big.txt';
    writeFileSync(join(ctx.workspaceDir, bigFile), 'C'.repeat(10000));
    const okShrink15 = await write(bigFile, 'C'.repeat(1500)) as { ok: boolean; autoApproved?: boolean };
    expect(okShrink15).toMatchObject({ ok: true, autoApproved: true });
    expect(disk(bigFile)).toBe('C'.repeat(1500));
    expect(seen).toHaveLength(1);

    writeFileSync(join(ctx.workspaceDir, bigFile), 'C'.repeat(10000));
    decision = 'denied';
    await expect(write(bigFile, 'C'.repeat(900))).rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    expect(seen).toHaveLength(2);
    expect(seen[1]!.summary).toContain('清空或大幅缩减');
    expect(disk(bigFile)).toBe('C'.repeat(10000));

    decision = 'approved';
    const approvedShrink = await write(bigFile, 'C'.repeat(900)) as { ok: boolean; autoApproved?: boolean };
    expect(approvedShrink).toMatchObject({ ok: true, autoApproved: false });
    expect(disk(bigFile)).toBe('C'.repeat(900));
    expect(isDestructiveShrink(4096, 410)).toBe(false);
    expect(isDestructiveShrink(4096, 409)).toBe(true);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('read_file 的 nextOffsetLine/sha256 与 edit_file 真实哈希并发保护成对生效', async () => {
  const ctx = createIsolatedTestContext();
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock });
  try {
    const service = new SessionService({
      storage, clock, approvalPort: { requestApproval: async (req) => ({
        approvalId: req.id, sessionId: req.sessionId, actionDigest: req.action.actionDigest,
        decision: 'approved', decidedByProcessId: 'fixture', reason: 'test', decidedAt: clock.nowIso(),
      }) },
    });
    const sessionId = service.createSession({ title: 'E02-E04', workspaceRoot: ctx.workspaceDir, permissionMode: 'ask' }).id;
    const turnId = storage.createTurn({ id: 'turn_e02_e04', sessionId, providerId: 'deepseek', modelId: 'deepseek-chat' }).id;
    const executor = createToolExecutor({
      service, clock, policy: { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath },
    });
    let seq = 0;
    const run = (tool: string, args: Record<string, unknown>) =>
      executor.executeTool(tool, { path: 'lines.txt', ...args }, { sessionId, turnId, callId: 'c_e_' + ++seq });
    const lines = Array.from({ length: 10 }, (_, i) => 'line' + (i + 1));
    writeFileSync(join(ctx.workspaceDir, 'lines.txt'), lines.join('\n') + '\n');
    const disk = () => readFileSync(join(ctx.workspaceDir, 'lines.txt'), 'utf8');

    const page1 = await run('read_file', { offsetLine: 1, limitLines: 4 }) as { sha256: string };
    expect(page1).toMatchObject({ ok: true, eof: false, nextOffsetLine: 5, returnedLines: 4 });
    expect(page1.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await run('read_file', { offsetLine: 5, limitLines: 4 })).toMatchObject({ ok: true, eof: false, nextOffsetLine: 9, returnedLines: 4 });
    expect(await run('read_file', { offsetLine: 9, limitLines: 4 })).toMatchObject({ ok: true, eof: true, nextOffsetLine: null, returnedLines: 2 });

    const edited = await run('edit_file', { expectedHash: page1.sha256, oldText: 'line1\n', newText: 'first-line\n' });
    expect(edited).toMatchObject({ ok: true });
    expect(disk().startsWith('first-line\n')).toBe(true);
    await expect(run('edit_file', { expectedHash: page1.sha256, oldText: 'line2\n', newText: 'stale-write\n' }))
      .rejects.toMatchObject({ code: 'APPROVAL_MISMATCH' });
    expect(disk()).toContain('line2\n');
    expect(disk()).not.toContain('stale-write');

    const placeholder = await run('edit_file', { expectedHash: '0'.repeat(64), oldText: 'line3\n', newText: 'third-line\n' }) as { warnings?: string[] };
    expect(placeholder).toMatchObject({ ok: true });
    expect(placeholder.warnings?.[0]).toContain('占位');
  } finally {
    storage.close();
    ctx.cleanup();
  }
});
