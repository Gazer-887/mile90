import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { UnsupportedBrowserPort, type BrowserPort } from '../../src/core/browser-port.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import {
  createToolExecutor,
  type HarnessActionPort,
  type HarnessUiActionEvent,
  type WorkbenchInspectState,
} from '../../src/core/tools/index.js';
import { WorkbenchMediaServer } from '../../src/main/workbench-media-server.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function approvingPort(clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_p30_1d',
        reason: 'test-approve',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

function createFakeBrowserPort(): BrowserPort {
  const page = {
    pageId: 'page_1',
    paneId: 'tab_browser_1',
    sessionId: 'sess_1',
    url: 'https://example.com/',
    title: 'Example',
    active: true,
    loading: false,
    canGoBack: false,
    canGoForward: false,
    takenOver: false,
    error: null,
    errorDetail: null,
  };
  const base = new UnsupportedBrowserPort();
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    available: true,
    listPages: () => [page],
    getPage: () => page,
    getActivePage: () => page,
    createTab: async () => page,
    activateTab: () => page,
    closeTab: async () => undefined,
    navigate: async (input: { url: string }) => ({
      pageId: page.pageId,
      url: input.url,
      title: 'Example Domain',
      status: 200,
      loading: false,
    }),
  }) as unknown as BrowserPort;
}

test('P30-1D L0 inspect_app：返回 goal(maxRounds=20)、todos、workbench(browser.hidden)、scratchpad 与 requires_team 原因码', async () => {
  const ctx = createIsolatedTestContext('jsll-p30-1d-l0-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_l0',
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: 'Harness L0 测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    const turn = storage.createTurn({
      id: 'turn_l0',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    service.setSessionGoal({
      sessionId: session.id,
      objective: '完成登录页并跑通单测',
      status: 'active',
      continuation: true,
    });
    storage.replaceTodos(session.id, [
      { id: 't1', content: '补齐单测', status: 'in_progress' },
      { id: 't2', content: '执行构建', status: 'pending' },
      { id: 't3', content: '拉取基线', status: 'completed' },
    ]);
    storage.saveScratchpadNote({ content: '待办备忘\n记得测暗黑模式', color: 'butter', pinned: true });

    const wbState: WorkbenchInspectState = {
      visible: false,
      activeTab: 'browser',
      openFiles: [path.join(ctx.workspaceDir, 'index.html')],
      browser: {
        tabCount: 1,
        activePageId: 'page_1',
        activeUrl: 'https://example.com',
        hidden: true,
      },
    };
    const harnessPort: HarnessActionPort = {
      isDesktopAvailable: () => true,
      getWorkbenchSnapshot: () => wbState,
      openTab: async ({ tab }) => ({ workbenchVisible: true, activeTab: tab }),
      openFile: async ({ canonicalPath, line }) => ({ workbenchVisible: true, path: canonicalPath, line }),
      previewHtml: async ({ mode }) => ({ workbenchVisible: true, url: 'http://127.0.0.1:9999/tok/index.html', title: 'Demo', mode }),
      openSettings: async ({ section }) => ({ opened: true, section }),
      revealBrowser: async () => ({ workbenchVisible: true }),
    };

    const exec = createToolExecutor({
      service,
      clock,
      harness: harnessPort,
      scratchpad: {
        listNotes: (archived) => storage!.listScratchpadNotes(archived),
        saveNote: (input) => storage!.saveScratchpadNote(input),
      },
    });

    const snapshot = (await exec.executeTool(
      'inspect_app',
      {},
      { sessionId: session.id, turnId: turn.id, callId: 'call_l0' },
    )) as Record<string, unknown>;

    assert.equal(snapshot.ok, true);
    const goal = snapshot.goal as Record<string, unknown>;
    assert.equal(goal.active, true);
    assert.equal(goal.objective, '完成登录页并跑通单测');
    assert.equal(goal.maxRounds, 20);

    const todos = snapshot.todos as Record<string, unknown>;
    assert.equal(todos.total, 3);
    assert.equal(todos.completed, 1);
    assert.equal(todos.inProgress, 1);
    assert.equal(todos.currentContent, '补齐单测');

    const workbench = snapshot.workbench as WorkbenchInspectState;
    assert.equal(workbench.visible, false);
    assert.equal(workbench.browser.hidden, true);
    assert.equal(workbench.browser.tabCount, 1);

    const scratchpad = snapshot.scratchpad as { activeCount: number; recentTitles: Array<{ title: string }> };
    assert.equal(scratchpad.activeCount, 1);
    assert.equal(scratchpad.recentTitles[0]?.title, '待办备忘');

    const tools = snapshot.tools as { disabled: Array<{ name: string; code?: string; reason: string }> };
    const postMsg = tools.disabled.find((d) => d.name === 'post_message');
    assert.ok(postMsg, '未建队时 tools.disabled 必须列出 post_message');
    assert.equal(postMsg?.code, 'requires_team');
    const exitPlan = tools.disabled.find((d) => d.name === 'exit_plan_mode');
    assert.equal(exitPlan?.code, 'requires_plan_mode');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('P30-1D L1 workbench_show 与 browser_navigate：无头降级、路径穿越拦截、白名单与自动展开工作台', async () => {
  const ctx = createIsolatedTestContext('jsll-p30-1d-l1-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    const htmlFile = path.join(ctx.workspaceDir, 'demo.html');
    const txtFile = path.join(ctx.workspaceDir, 'notes.txt');
    const outsideHtml = path.join(ctx.rootDir, 'outside.html');
    fs.writeFileSync(htmlFile, '<!doctype html><title>Demo</title><h1>Hi</h1>', 'utf8');
    fs.writeFileSync(txtFile, 'line1\nline2\n', 'utf8');
    fs.writeFileSync(outsideHtml, '<h1>secret</h1>', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_l1',
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: 'Harness L1 测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    const turn = storage.createTurn({
      id: 'turn_l1',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const callCtx = { sessionId: session.id, turnId: turn.id, callId: 'call_l1' };

    // 1. 无头 CLI 环境：workbench_show 优雅返回 desktop_only，不崩溃
    const headlessExec = createToolExecutor({ service, clock });
    const headlessTab = (await headlessExec.executeTool(
      'workbench_show',
      { action: 'open_tab', tab: 'browser' },
      callCtx,
    )) as Record<string, unknown>;
    assert.equal(headlessTab.ok, false);
    assert.equal(headlessTab.reason, 'desktop_only');

    // 2. 桌面环境：成对断言（有效路径调进端口；越界/非法参数拒绝且端口调用次数为 0）
    let previewCalls = 0;
    let openFileCalls = 0;
    let revealCalls = 0;
    let openSettingsSection: string | null = null;
    const desktopPort: HarnessActionPort = {
      isDesktopAvailable: () => true,
      openTab: async ({ tab }) => ({ workbenchVisible: true, activeTab: tab }),
      openFile: async ({ canonicalPath, line }) => {
        openFileCalls += 1;
        return { workbenchVisible: true, path: canonicalPath, line };
      },
      previewHtml: async ({ mode }) => {
        previewCalls += 1;
        return { workbenchVisible: true, url: 'http://127.0.0.1:43210/tok/demo.html', title: 'Demo', mode };
      },
      openSettings: async ({ section }) => {
        openSettingsSection = section;
        return { opened: true, section };
      },
      revealBrowser: async () => {
        revealCalls += 1;
        return { workbenchVisible: true };
      },
    };
    const desktopExec = createToolExecutor({
      service,
      clock,
      harness: desktopPort,
      browser: createFakeBrowserPort(),
      autoOpenWorkbenchOnPreview: () => true,
    });

    // 2a. preview_html 拒绝 ../ 路径穿越、file:// 协议与非 HTML 文件（成对断言 previewCalls === 0）
    await assert.rejects(
      () =>
        desktopExec.executeTool(
          'workbench_show',
          { action: 'preview_html', path: '../outside.html' },
          callCtx,
        ),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
      '../outside.html 必须被安全策略拒绝',
    );
    const fileUrlRes = (await desktopExec.executeTool(
      'workbench_show',
      { action: 'preview_html', path: `file:///${htmlFile.replace(/\\/g, '/')}` },
      callCtx,
    )) as Record<string, unknown>;
    assert.equal(fileUrlRes.ok, false, 'file:// 协议必须被拦截');
    const nonHtmlRes = (await desktopExec.executeTool(
      'workbench_show',
      { action: 'preview_html', path: 'notes.txt' },
      callCtx,
    )) as Record<string, unknown>;
    assert.equal(nonHtmlRes.ok, false, '非 .html/.htm 文件必须被拦截');
    assert.equal(previewCalls, 0, '非法 preview_html 调用不得触达宿主预览端口');

    // 前提校准：工作区内合法 .html 确实会触达 previewHtml 端口并返回 workbenchVisible
    const okPreview = (await desktopExec.executeTool(
      'workbench_show',
      { action: 'preview_html', path: 'demo.html', mode: 'static' },
      callCtx,
    )) as Record<string, unknown>;
    assert.equal(okPreview.ok, true);
    assert.equal(okPreview.mode, 'static');
    assert.equal(okPreview.workbenchVisible, true);
    assert.equal(previewCalls, 1);

    // 2b. open_file 与 open_settings 白名单
    const okOpenFile = (await desktopExec.executeTool(
      'workbench_show',
      { action: 'open_file', path: 'notes.txt', line: 2 },
      callCtx,
    )) as Record<string, unknown>;
    assert.equal(okOpenFile.ok, true);
    assert.equal(okOpenFile.line, 2);
    assert.equal(openFileCalls, 1);

    const badSettings = (await desktopExec.executeTool(
      'workbench_show',
      { action: 'open_settings', section: 'danger-zone' },
      callCtx,
    )) as Record<string, unknown>;
    assert.equal(badSettings.ok, false);
    assert.equal(openSettingsSection, null);

    const okSettings = (await desktopExec.executeTool(
      'workbench_show',
      { action: 'open_settings', section: 'agents-browser' },
      callCtx,
    )) as Record<string, unknown>;
    assert.equal(okSettings.ok, true);
    assert.equal(openSettingsSection, 'agents-browser');

    // 受保护文件（.env）拒绝通过 open_file 打开（成对断言 openFileCalls 不增加）
    const secretEnv = path.join(ctx.workspaceDir, '.env');
    fs.writeFileSync(secretEnv, 'API_KEY=secret\n', 'utf8');
    await assert.rejects(
      () =>
        desktopExec.executeTool(
          'workbench_show',
          { action: 'open_file', path: '.env' },
          callCtx,
        ),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
      '受保护路径 .env 不允许通过 workbench_show(open_file) 绕过打开',
    );
    assert.equal(openFileCalls, 1, '被拒的 open_file 不得触达宿主打开端口');

    // 2c. browser_navigate: file:// 提示改用 preview_html；http(s) 自动展开右工作台
    const fileNavRes = (await desktopExec.executeTool(
      'browser_navigate',
      { url: 'file:///C:/demo.html' },
      callCtx,
    )) as Record<string, unknown>;
    assert.equal(fileNavRes.ok, false);
    assert.ok(String(fileNavRes.message ?? '').includes('preview_html'), 'file:// 报错应指引改用 preview_html');

    const navRes = (await desktopExec.executeTool(
      'browser_navigate',
      { url: 'https://example.com/' },
      callCtx,
    )) as Record<string, unknown>;
    assert.equal(navRes.url, 'https://example.com/');
    assert.equal(navRes.workbenchVisible, true);
    assert.equal(revealCalls, 1);

    const hiddenNavRes = (await desktopExec.executeTool(
      'browser_navigate',
      { url: 'https://example.com/', reveal: false },
      callCtx,
    )) as Record<string, unknown>;
    assert.equal(hiddenNavRes.url, 'https://example.com/');
    assert.equal(hiddenNavRes.workbenchVisible, false);
    assert.equal(revealCalls, 1, '显式 reveal=false 不应触发工作台展开');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('P30-1D L2 goal_manage 与 scratchpad_manage：主会话硬锁、成对落库校验与只归档禁硬删', async () => {
  const ctx = createIsolatedTestContext('jsll-p30-1d-l2-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_l2',
      approvalPort: approvingPort(clock),
    });
    const mainSession = service.createSession({
      title: '主会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    const sideSession = service.createSideSession({
      parentSessionId: mainSession.id,
      question: '检查支线边界',
    });
    const subagentSession = storage.createSession({
      title: '子代理会话',
      workspaceRoot: ctx.workspaceDir,
      kind: 'subagent',
      parentSessionId: mainSession.id,
    });
    const mainTurn = storage.createTurn({
      id: 'turn_main',
      sessionId: mainSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const sideTurn = storage.createTurn({
      id: 'turn_side',
      sessionId: sideSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const subTurn = storage.createTurn({
      id: 'turn_sub',
      sessionId: subagentSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    const uiEvents: HarnessUiActionEvent[] = [];
    const harnessPort: HarnessActionPort = {
      isDesktopAvailable: () => true,
      openTab: async ({ tab }) => ({ workbenchVisible: true, activeTab: tab }),
      openFile: async ({ canonicalPath, line }) => ({ workbenchVisible: true, path: canonicalPath, line }),
      previewHtml: async ({ mode }) => ({ workbenchVisible: true, url: 'http://127.0.0.1:1/a.html', title: 'a', mode }),
      openSettings: async ({ section }) => ({ opened: true, section }),
      revealBrowser: async () => ({ workbenchVisible: true }),
      notifyUiAction: (ev) => uiEvents.push(ev),
    };
    const exec = createToolExecutor({
      service,
      clock,
      harness: harnessPort,
      scratchpad: {
        listNotes: (archived) => storage!.listScratchpadNotes(archived),
        saveNote: (input) => storage!.saveScratchpadNote(input),
      },
    });

    // 1. 主会话创建 / 暂停 / 恢复 Goal
    const setRes = (await exec.executeTool(
      'goal_manage',
      { action: 'set', objective: '跑通 Harness V2 全套验收' },
      { sessionId: mainSession.id, turnId: mainTurn.id, callId: 'c_goal_set' },
    )) as Record<string, unknown>;
    assert.equal(setRes.ok, true);
    const savedGoal = storage.getSessionGoal(mainSession.id);
    assert.equal(savedGoal?.objective, '跑通 Harness V2 全套验收');
    assert.equal(savedGoal?.maxRounds, 20);
    assert.ok(uiEvents.some((e) => e.kind === 'goal_changed' && e.action === 'set'));

    // 2. 支线会话与子代理调用 goal_manage 写操作必须被拒且 DB 未变（成对断言）
    await assert.rejects(
      () =>
        exec.executeTool(
          'goal_manage',
          { action: 'set', objective: '恶意篡改目标' },
          { sessionId: sideSession.id, turnId: sideTurn.id, callId: 'c_goal_side' },
        ),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
    );
    await assert.rejects(
      () =>
        exec.executeTool(
          'goal_manage',
          { action: 'set', objective: '子代理篡改目标' },
          { sessionId: subagentSession.id, turnId: subTurn.id, callId: 'c_goal_sub' },
        ),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
    );
    assert.equal(storage.getSessionGoal(sideSession.id), null, '支线会话库中不得写入目标');
    assert.equal(storage.getSessionGoal(subagentSession.id), null, '子代理会话库中不得写入目标');
    assert.equal(storage.getSessionGoal(mainSession.id)?.objective, '跑通 Harness V2 全套验收');

    // 3. scratchpad_manage：create -> update -> 拒绝 delete（数据犹在）-> archive -> 拒绝超长与非法色
    const createdNote = (await exec.executeTool(
      'scratchpad_manage',
      { action: 'create', content: '测试便签首行\n细节内容', color: 'mint', pinned: true },
      { sessionId: mainSession.id, turnId: mainTurn.id, callId: 'c_sp_create' },
    )) as { ok: boolean; note: { id: string; color: string; pinned: boolean } };
    assert.equal(createdNote.ok, true);
    assert.equal(createdNote.note.color, 'mint');
    const noteId = createdNote.note.id;

    const deleteRes = (await exec.executeTool(
      'scratchpad_manage',
      { action: 'delete', id: noteId },
      { sessionId: mainSession.id, turnId: mainTurn.id, callId: 'c_sp_delete' },
    )) as Record<string, unknown>;
    assert.equal(deleteRes.ok, false, '必须拒绝硬删除 delete');
    assert.equal(storage.listScratchpadNotes(false).length, 1, '拒绝 delete 后便签必须完好留存');

    const badColorRes = (await exec.executeTool(
      'scratchpad_manage',
      { action: 'create', content: '非法颜色', color: 'neon-pink' },
      { sessionId: mainSession.id, turnId: mainTurn.id, callId: 'c_sp_bad_color' },
    )) as Record<string, unknown>;
    assert.equal(badColorRes.ok, false);

    const tooLongRes = (await exec.executeTool(
      'scratchpad_manage',
      { action: 'create', content: 'x'.repeat(20_005) },
      { sessionId: mainSession.id, turnId: mainTurn.id, callId: 'c_sp_too_long' },
    )) as Record<string, unknown>;
    assert.equal(tooLongRes.ok, false);
    assert.equal(storage.listScratchpadNotes(false).length, 1);

    const archiveRes = (await exec.executeTool(
      'scratchpad_manage',
      { action: 'archive', id: noteId },
      { sessionId: mainSession.id, turnId: mainTurn.id, callId: 'c_sp_archive' },
    )) as Record<string, unknown>;
    assert.equal(archiveRes.ok, true);
    assert.equal(storage.listScratchpadNotes(false).length, 0);
    assert.equal(storage.listScratchpadNotes(true).length, 1);
    assert.ok(uiEvents.some((e) => e.kind === 'scratchpad_changed' && e.action === 'archive'));
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('P30-1D WorkbenchMediaServer preview_html：static 模式注入禁脚本 CSP，interactive 模式放行脚本', async () => {
  const ctx = createIsolatedTestContext('jsll-p30-1d-media-');
  const server = new WorkbenchMediaServer();
  try {
    const htmlPath = path.join(ctx.workspaceDir, 'preview.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><head><title>Test</title></head><body><script>1</script></body></html>', 'utf8');

    const staticServed = await server.serveHtmlFile({
      rootDir: ctx.workspaceDir,
      filePath: htmlPath,
      mode: 'static',
    });
    const staticResp = await fetch(staticServed.url);
    assert.equal(staticResp.status, 200);
    const staticCsp = staticResp.headers.get('content-security-policy') ?? '';
    assert.ok(staticCsp.includes("script-src 'none'"), `static 模式必须禁止脚本，实际 CSP: ${staticCsp}`);

    const interactiveServed = await server.serveHtmlFile({
      rootDir: ctx.workspaceDir,
      filePath: htmlPath,
      mode: 'interactive',
    });
    const interactiveResp = await fetch(interactiveServed.url);
    assert.equal(interactiveResp.status, 200);
    const interactiveCsp = interactiveResp.headers.get('content-security-policy') ?? '';
    assert.equal(interactiveCsp.includes("script-src 'none'"), false, 'interactive 模式不应禁用脚本');
  } finally {
    await server.dispose();
    ctx.cleanup();
  }
});

test('P30-1D 只读角色/只读子代理不得写便签墙：create 被拒且库零变更，list 仍可用（成对断言）', async () => {
  const ctx = createIsolatedTestContext('jsll-p30-1d-readonly-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_ro',
      approvalPort: approvingPort(clock),
    });
    const parentSession = service.createSession({
      title: '协调会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    const verifierSession = storage.createSession({
      title: '复核员会话',
      workspaceRoot: ctx.workspaceDir,
      kind: 'member',
      parentSessionId: parentSession.id,
      permissionMode: 'full',
    });
    const subagentSession = storage.createSession({
      title: '只读子代理会话',
      workspaceRoot: ctx.workspaceDir,
      kind: 'subagent',
      parentSessionId: parentSession.id,
    });
    const verifierTurn = storage.createTurn({
      id: 'turn_ro_verifier',
      sessionId: verifierSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const subTurn = storage.createTurn({
      id: 'turn_ro_sub',
      sessionId: subagentSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    // 复核员是只读角色；子代理关掉写开关。两者都不是会话级只读（permissionMode=full）。
    const teamPorts = {
      resolveMemberContext: (sessionId: string) =>
        sessionId === verifierSession.id
          ? {
              teamId: 'team_ro',
              teamTitle: '只读队',
              memberId: 'mem_ro',
              memberName: '复核员',
              role: 'verifier',
              teamReadonly: false,
              enableWrite: true,
              enableMcp: false,
              enableSubagent: false,
              spawnedByMemberId: null,
              workspacePath: ctx.workspaceDir,
            }
          : null,
    } as unknown as Parameters<typeof createToolExecutor>[0]['team'];
    const subagentPorts = {
      canUseSubagentTool: () => true,
      resolveSubagentContext: (sessionId: string) =>
        sessionId === subagentSession.id
          ? { enableWrite: false, enableMcp: false, agentName: '只读子代理' }
          : null,
    } as unknown as Parameters<typeof createToolExecutor>[0]['subagent'];

    const exec = createToolExecutor({
      service,
      clock,
      team: teamPorts,
      subagent: subagentPorts,
      scratchpad: {
        listNotes: (archived) => storage!.listScratchpadNotes(archived),
        saveNote: (input) => storage!.saveScratchpadNote(input),
      },
    });

    // 前提校准：只读角色确实拿得到 scratchpad_manage 且 list 可用（否则「被拒」是假绿）。
    const listRes = (await exec.executeTool(
      'scratchpad_manage',
      { action: 'list' },
      { sessionId: verifierSession.id, turnId: verifierTurn.id, callId: 'c_ro_list' },
    )) as Record<string, unknown>;
    assert.equal(listRes.ok, true, '只读角色仍应能只读列出便签');

    // 只读团队角色：create 必须被拒，且库零变更（成对断言）。
    await assert.rejects(
      () =>
        exec.executeTool(
          'scratchpad_manage',
          { action: 'create', content: '复核员越权写便签' },
          { sessionId: verifierSession.id, turnId: verifierTurn.id, callId: 'c_ro_create' },
        ),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
      '只读团队角色不得新增便签',
    );
    // 只读子代理：archive 同样必须被拒，且库零变更。
    await assert.rejects(
      () =>
        exec.executeTool(
          'scratchpad_manage',
          { action: 'create', content: '只读子代理越权写便签' },
          { sessionId: subagentSession.id, turnId: subTurn.id, callId: 'c_ro_sub_create' },
        ),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
      '只读子代理不得新增便签',
    );
    assert.equal(storage.listScratchpadNotes(false).length, 0, '被拒的写入不得落库');
    assert.equal(storage.listScratchpadNotes(true).length, 0, '被拒的写入不得落库');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
