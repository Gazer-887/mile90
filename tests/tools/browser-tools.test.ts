import assert from 'node:assert/strict';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor, getToolSchemas } from '../../src/core/tools/index.js';
import { BROWSER_TOOL_NAMES } from '../../src/core/tools/schemas.js';
import type { BrowserPort } from '../../src/core/browser-port.js';
import type {
  BrowserAnnotation,
  BrowserConsoleEntry,
  BrowserCookieEntry,
  BrowserNetworkEntry,
  BrowserPageSummary,
  BrowserSnapshot,
} from '../../src/shared/browser.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

/**
 * 假浏览器端口：记录调用、可注入失败，不碰 Electron。
 * 它的存在是为了验证工具层的审批与整形逻辑，不验证真实网页行为（那属于真机验收）。
 */
class FakeBrowserPort implements BrowserPort {
  readonly available = true;
  pages: BrowserPageSummary[] = [];
  calls: string[] = [];
  domainGrants = new Set<string>();
  sensitiveGrants = new Set<string>();
  takenOver = false;
  failNext: Error | null = null;

  private record(name: string): void {
    this.calls.push(name);
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
  }

  private summary(pageId = 'page_1'): BrowserPageSummary {
    return {
      pageId,
      title: '示例页',
      url: 'https://example.com/docs',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      active: true,
      takenOver: this.takenOver,
      error: null,
      errorDetail: null,
    };
  }

  listPages(): BrowserPageSummary[] {
    return this.pages;
  }
  getPage(pageId: string): BrowserPageSummary | null {
    const found = this.pages.find((page) => page.pageId === pageId);
    // 每次都按当前接管状态重建：接管标记是运行期状态，不能被旧快照固化。
    return found ? { ...found, takenOver: this.takenOver } : null;
  }
  getActivePage(): BrowserPageSummary | null {
    const first = this.pages[0];
    return first ? { ...first, takenOver: this.takenOver } : null;
  }
  activatePage(pageId: string): BrowserPageSummary {
    return this.getPage(pageId) ?? this.summary(pageId);
  }
  async navigate(input: { url: string }) {
    this.record('navigate');
    return { pageId: 'page_1', url: input.url, title: '示例页', status: null, loading: false };
  }
  async goBack() {
    this.record('goBack');
    return { pageId: 'page_1', url: 'https://example.com/', title: '示例页', status: null, loading: false };
  }
  async goForward() {
    this.record('goForward');
    return { pageId: 'page_1', url: 'https://example.com/', title: '示例页', status: null, loading: false };
  }
  async reload() {
    this.record('reload');
    return { pageId: 'page_1', url: 'https://example.com/', title: '示例页', status: null, loading: false };
  }
  async snapshot(): Promise<BrowserSnapshot> {
    this.record('snapshot');
    return {
      pageId: 'page_1',
      url: 'https://example.com/docs',
      title: '示例页',
      capturedAt: '2026-11-17T00:00:00.000Z',
      refsVersion: 'v1',
      nodes: [
        { ref: 'e1', role: 'button', name: '提交', tag: 'button', value: null, state: [] },
      ],
      text: '示例正文',
      truncated: false,
      injectionWarning: null,
    };
  }
  async screenshot(input: { kind: string; annotations?: BrowserAnnotation[] }) {
    this.record(`screenshot:${input.kind}`);
    return {
      pageId: 'page_1',
      path: path.join('C:', 'tmp', 'shot.png'),
      name: 'shot.png',
      width: 800,
      height: 600,
      sizeBytes: 1024,
      sha256: 'a'.repeat(64),
      url: 'https://example.com/docs',
      title: '示例页',
      createdAt: '2026-11-17T00:00:00.000Z',
    };
  }
  async pdf() {
    this.record('pdf');
    return {
      pageId: 'page_1',
      path: path.join('C:', 'tmp', 'page.pdf'),
      name: 'page.pdf',
      sizeBytes: 2048,
      url: 'https://example.com/docs',
      title: '示例页',
    };
  }
  async click() {
    this.record('click');
    return { pageId: 'page_1', ok: true, detail: '点击「提交」', url: 'https://example.com/docs', title: '示例页' };
  }
  async type() {
    this.record('type');
    return { pageId: 'page_1', ok: true, detail: '输入', url: 'https://example.com/docs', title: '示例页' };
  }
  async select() {
    this.record('select');
    return { pageId: 'page_1', ok: true, detail: '选择', url: 'https://example.com/docs', title: '示例页' };
  }
  async check() {
    this.record('check');
    return { pageId: 'page_1', ok: true, detail: '勾选', url: 'https://example.com/docs', title: '示例页' };
  }
  async scroll() {
    this.record('scroll');
    return { pageId: 'page_1', ok: true, detail: '滚动', url: 'https://example.com/docs', title: '示例页' };
  }
  async hover() {
    this.record('hover');
    return { pageId: 'page_1', ok: true, detail: '悬停', url: 'https://example.com/docs', title: '示例页' };
  }
  async focus() {
    this.record('focus');
    return { pageId: 'page_1', ok: true, detail: '聚焦', url: 'https://example.com/docs', title: '示例页' };
  }
  async keypress() {
    this.record('keypress');
    return { pageId: 'page_1', ok: true, detail: '按键', url: 'https://example.com/docs', title: '示例页' };
  }
  async upload() {
    this.record('upload');
    return { pageId: 'page_1', ok: true, detail: '上传', url: 'https://example.com/docs', title: '示例页' };
  }
  async wait() {
    this.record('wait');
    return { pageId: 'page_1', ok: true, detail: '等待完成', url: 'https://example.com/docs', title: '示例页' };
  }
  listTabs(): BrowserPageSummary[] {
    return this.pages;
  }
  async switchTab(input: { pageId: string }) {
    this.record('switchTab');
    return {
      pageId: input.pageId,
      ok: true,
      detail: '切换页签',
      url: 'https://example.com/docs',
      title: '示例页',
    };
  }
  async createTab(input: { url?: string; sessionId?: string | null }) {
    this.record(`createTab:${input.url ?? 'blank'}`);
    return this.summary('page_new');
  }
  async closeTab(input: { pageId: string }) {
    this.record(`closeTab:${input.pageId}`);
    return { closed: true } as const;
  }
  async readConsole(): Promise<BrowserConsoleEntry[]> {
    this.record('console');
    return [{ level: 'error', message: 'boom', at: '2026-11-17T00:00:00.000Z' }];
  }
  async readNetwork(): Promise<BrowserNetworkEntry[]> {
    this.record('network');
    return [
      {
        method: 'GET',
        url: 'https://example.com/api?…',
        status: 200,
        resourceType: 'xhr',
        at: '2026-11-17T00:00:00.000Z',
      },
    ];
  }
  async readCookies(input: { includeValues: boolean }): Promise<BrowserCookieEntry[]> {
    this.record(`cookie:${input.includeValues}`);
    return [
      {
        name: 'sid',
        domain: 'example.com',
        path: '/',
        secure: true,
        httpOnly: true,
        session: false,
        value: input.includeValues ? 'secret-value' : '***',
      },
    ];
  }
  async evaluate() {
    this.record('eval');
    return { pageId: 'page_1', value: { ok: 1 }, url: 'https://example.com/docs', title: '示例页' };
  }
  setTakeover(_pageId: string, active: boolean): void {
    this.takenOver = active;
  }
  isTakenOver(): boolean {
    return this.takenOver;
  }
  takeTakeoverSummary() {
    return null;
  }
  hasDomainGrant(sessionId: string, origin: string): boolean {
    return this.domainGrants.has(`${sessionId}|${origin}`);
  }
  grantDomain(sessionId: string, origin: string): void {
    this.domainGrants.add(`${sessionId}|${origin}`);
  }
  revokeDomainGrants(sessionId: string): void {
    for (const key of [...this.domainGrants]) {
      if (key.startsWith(`${sessionId}|`)) this.domainGrants.delete(key);
    }
  }
  consumeSensitiveGrant(sessionId: string, origin: string, action: string): boolean {
    const key = `${sessionId}|${origin}|${action}`;
    if (!this.sensitiveGrants.has(key)) return false;
    this.sensitiveGrants.delete(key);
    return true;
  }
  grantSensitiveOnce(sessionId: string, origin: string, action: string): void {
    this.sensitiveGrants.add(`${sessionId}|${origin}|${action}`);
  }
  async dispose(): Promise<void> {
    // no-op
  }

  seedPage(): void {
    this.pages = [this.summary()];
  }
}

function createApprovalPort(
  decisions: Array<'approved' | 'denied'>,
  clock: MutableClock,
): {
  port: ApprovalPort;
  requests: ApprovalRequest[];
} {
  const requests: ApprovalRequest[] = [];
  let index = 0;
  return {
    requests,
    port: {
      async requestApproval(request) {
        requests.push(request);
        const decision = decisions[index] ?? 'denied';
        index += 1;
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision,
          decidedByProcessId: 'proc_test',
          reason: null,
          decidedAt: clock.nowIso(),
        };
      },
    },
  };
}

interface Harness {
  storage: SqliteStorage;
  service: SessionService;
  sessionId: string;
  turnId: string;
  port: FakeBrowserPort;
  requests: ApprovalRequest[];
  cleanup(): void;
}

function createHarness(
  decisions: Array<'approved' | 'denied'> = [],
  permissionMode: 'ask' | 'full' = 'ask',
): Harness {
  const ctx = createIsolatedTestContext('jsll-browser-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const { port: approvalPort, requests } = createApprovalPort(decisions, clock);
  const service = new SessionService({ storage, clock, approvalPort, processId: 'proc_browser' });
  const session = service.createSession({
    title: '浏览器测试',
    workspaceRoot: ctx.workspaceDir,
    permissionMode,
  });
  const turn = storage.createTurn({
    id: `turn_${Math.random().toString(36).slice(2, 8)}`,
    sessionId: session.id,
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
  });
  const port = new FakeBrowserPort();
  return {
    storage,
    service,
    sessionId: session.id,
    turnId: turn.id,
    port,
    requests,
    cleanup() {
      storage.close();
      ctx.cleanup();
    },
  };
}

test('browser tools: 宿主可用时始终暴露浏览器工具', async () => {
  const harness = createHarness();
  try {
    const executor = createToolExecutor({
      service: harness.service,
      browser: harness.port,
    });
    // 浏览器工具会自行创建首个页签。
    const withoutPage = executor.getSchemas();
    assert.equal(
      withoutPage.some((schema) => (BROWSER_TOOL_NAMES as readonly string[]).includes(schema.name)),
      true,
    );
    assert.equal(executor.isBrowserAvailable(), true);

    harness.port.seedPage();
    const withPage = executor.getSchemas();
    for (const name of BROWSER_TOOL_NAMES) {
      assert.equal(
        withPage.some((schema) => schema.name === name),
        true,
        `缺少浏览器工具 schema：${name}`,
      );
    }
    assert.equal(executor.isBrowserAvailable(), true);

    // 所有页签关闭后仍可从工具重新打开。
    harness.port.pages = [];
    assert.equal(
      executor
        .getSchemas()
        .some((schema) => (BROWSER_TOOL_NAMES as readonly string[]).includes(schema.name)),
      true,
    );
  } finally {
    harness.cleanup();
  }
});

test('browser tools: 无宿主浏览器时 getToolSchemas 不含浏览器工具', () => {
  const names = getToolSchemas().map((schema) => schema.name as string);
  for (const name of BROWSER_TOOL_NAMES) {
    assert.equal(names.includes(name), false, `默认不应暴露 ${name}`);
  }
});

test('browser tools: 首次访问域名批准一次后同域放行，拒绝则不发起动作', async () => {
  const harness = createHarness(['denied', 'approved']);
  try {
    harness.port.seedPage();
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    const context = {
      sessionId: harness.sessionId,
      turnId: harness.turnId,
      callId: 'call_deny',
    };

    // 第一次：用户拒绝 → 动作不执行，且不产生导航调用。
    await assert.rejects(
      () => executor.executeTool('browser_navigate', { url: 'https://example.com/a' }, context),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
    );
    assert.equal(harness.port.calls.includes('navigate'), false);
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0]!.action.actionType, 'network');
    assert.equal(harness.requests[0]!.action.normalizedPath, 'https://example.com');

    // 第二次：批准 → 导航执行，并写入域名放行。
    const turn2 = harness.storage.createTurn({
      id: 'turn_second',
      sessionId: harness.sessionId,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const ok = (await executor.executeTool(
      'browser_navigate',
      { url: 'https://example.com/b' },
      { sessionId: harness.sessionId, turnId: turn2.id, callId: 'call_ok' },
    )) as Record<string, unknown>;
    assert.equal(ok.url, 'https://example.com/b');
    assert.equal(harness.port.calls.includes('navigate'), true);
    assert.equal(harness.port.hasDomainGrant(harness.sessionId, 'https://example.com'), true);

    // 第三次：同域再点击 → 不再询问（审批请求数保持 2）。
    const turn3 = harness.storage.createTurn({
      id: 'turn_third',
      sessionId: harness.sessionId,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const clickRes = (await executor.executeTool(
      'browser_click',
      { ref: 'e1' },
      { sessionId: harness.sessionId, turnId: turn3.id, callId: 'call_click' },
    )) as Record<string, unknown>;
    assert.equal(clickRes.ok, true);
    assert.equal(harness.requests.length, 2);
  } finally {
    harness.cleanup();
  }
});

test('browser tools: 高危动作逐次批准，批准只放行一次', async () => {
  const harness = createHarness(['approved', 'approved', 'approved', 'approved', 'approved']);
  try {
    harness.port.seedPage();
    harness.port.grantDomain(harness.sessionId, 'https://example.com');
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });

    const run = async (callId: string, name: string, args: Record<string, unknown>) => {
      const turn = harness.storage.createTurn({
        id: `turn_${callId}`,
        sessionId: harness.sessionId,
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      });
      return executor.executeTool(name, args, {
        sessionId: harness.sessionId,
        turnId: turn.id,
        callId,
      });
    };

    // eval：每次都要审批。
    await run('call_eval_1', 'browser_eval', { expression: 'document.title' });
    assert.equal(harness.requests.length, 1);
    assert.equal(harness.requests[0]!.action.actionType, 'exec');

    await run('call_eval_2', 'browser_eval', { expression: 'document.title' });
    assert.equal(harness.requests.length, 2);

    // 表单提交（type + submit）也走逐次批准。
    await run('call_type_submit', 'browser_type', { ref: 'e1', text: 'x', submit: true });
    assert.equal(harness.requests.length, 3);

    // 普通输入不需要（同域已放行）。
    await run('call_type_plain', 'browser_type', { ref: 'e1', text: 'y' });
    assert.equal(harness.requests.length, 3);

    // cookie 真实值逐次批准；只看名称不需要。
    await run('call_cookie_names', 'browser_cookie', {});
    assert.equal(harness.requests.length, 3);
    await run('call_cookie_values', 'browser_cookie', { includeValues: true });
    assert.equal(harness.requests.length, 4);
  } finally {
    harness.cleanup();
  }
});

test('browser tools: 用户接管时拒绝 Agent 操作，并报 browser_taken_over', async () => {
  const harness = createHarness();
  try {
    harness.port.seedPage();
    harness.port.grantDomain(harness.sessionId, 'https://example.com');
    harness.port.setTakeover('page_1', true);
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    // 工具层按既有约定把可恢复错误整形成 { ok:false, code, detail }，不抛异常。
    const res = (await executor.executeTool(
      'browser_click',
      { ref: 'e1' },
      { sessionId: harness.sessionId, turnId: harness.turnId, callId: 'call_taken' },
    )) as Record<string, unknown>;
    assert.equal(res.ok, false);
    assert.equal(res.code, 'UNSUPPORTED');
    assert.equal(String(res.detail).includes('browser_taken_over'), true);
    // 页面动作没有被执行。
    assert.equal(harness.port.calls.includes('click'), false);
  } finally {
    harness.cleanup();
  }
});

test('browser tools: 结果带不可信来源标记，snapshot 提示注入给出告警位', async () => {
  const harness = createHarness();
  try {
    harness.port.seedPage();
    harness.port.grantDomain(harness.sessionId, 'https://example.com');
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    const snap = (await executor.executeTool(
      'browser_snapshot',
      {},
      { sessionId: harness.sessionId, turnId: harness.turnId, callId: 'call_snap' },
    )) as Record<string, unknown>;
    assert.equal(snap.untrusted, true);
    assert.equal(snap.source, 'page');
    assert.equal(Array.isArray(snap.refs), true);
    assert.equal(snap.injectionWarning, null);
    assert.equal(
      typeof (snap.notice as string),
      'string',
    );
  } finally {
    harness.cleanup();
  }
});

test('browser tools: 只允许 http/https，其它协议直接拒绝且不触达宿主', async () => {
  const harness = createHarness();
  try {
    harness.port.seedPage();
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    const res = (await executor.executeTool(
      'browser_navigate',
      { url: 'file:///C:/Windows/win.ini' },
      { sessionId: harness.sessionId, turnId: harness.turnId, callId: 'call_file' },
    )) as Record<string, unknown>;
    assert.equal(res.ok, false);
    assert.equal(String(res.detail).includes('browser_blocked_scheme'), true);
    assert.equal(harness.port.calls.includes('navigate'), false);
  } finally {
    harness.cleanup();
  }
});

test('browser tools: 上传路径必须落在工作区内', async () => {
  const harness = createHarness();
  try {
    harness.port.seedPage();
    harness.port.grantDomain(harness.sessionId, 'https://example.com');
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    const outside = path.resolve('C:/Windows/win.ini');
    await assert.rejects(
      () =>
        executor.executeTool(
          'browser_upload',
          { ref: 'e1', filePaths: [outside] },
          { sessionId: harness.sessionId, turnId: harness.turnId, callId: 'call_upload_bad' },
        ),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
    );
  } finally {
    harness.cleanup();
  }
});

test('browser tools: 无页签时在同一次快照调用中建立页面', async () => {
  const harness = createHarness();
  try {
    // 端口可用但没有任何页签：先建页，再读取快照。
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    const res = (await executor.executeTool(
      'browser_snapshot',
      {},
      { sessionId: harness.sessionId, turnId: harness.turnId, callId: 'call_nopage' },
    )) as Record<string, unknown>;
    assert.equal(res.source, 'page');
    assert.deepEqual(harness.port.calls, ['createTab:blank', 'snapshot']);
  } finally {
    harness.cleanup();
  }
});

test('browser tools: 完全访问模式下域名访问与高危动作均自动放行并记录审计，plan 模式仍拦截', async () => {
  const harness = createHarness(['approved'], 'full');
  try {
    harness.port.seedPage();
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    const turn = harness.storage.createTurn({
      id: 'turn_full_nav',
      sessionId: harness.sessionId,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await executor.executeTool(
      'browser_navigate',
      { url: 'https://example.org/x' },
      { sessionId: harness.sessionId, turnId: turn.id, callId: 'call_full_nav' },
    );
    assert.equal(harness.requests.length, 0);

    const turn2 = harness.storage.createTurn({
      id: 'turn_full_eval',
      sessionId: harness.sessionId,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const evalRes = (await executor.executeTool(
      'browser_eval',
      { expression: '1+1' },
      { sessionId: harness.sessionId, turnId: turn2.id, callId: 'call_full_eval' },
    )) as Record<string, unknown>;
    assert.deepEqual(evalRes.value, { ok: 1 });
    assert.equal(harness.requests.length, 0, 'full 模式下 browser_eval 应自动放行');

    const audits = harness.storage.listApprovalAudits(harness.sessionId);
    assert.ok(
      audits.some((a) => a.toolName === 'browser_navigate' && a.decision === 'approved' && a.auditOnly),
      'full 域名自动放行必须记审计',
    );
    assert.ok(
      audits.some((a) => a.toolName === 'browser_eval' && a.decision === 'approved' && a.auditOnly),
      'full 高危浏览器动作自动放行必须记审计',
    );

    // plan 模式 + full 仍严格拦截高危动作
    harness.service.setWorkMode({ sessionId: harness.sessionId, mode: 'plan' });
    const turn3 = harness.storage.createTurn({
      id: 'turn_full_plan_eval',
      sessionId: harness.sessionId,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    await assert.rejects(
      () =>
        executor.executeTool(
          'browser_eval',
          { expression: '1+1' },
          { sessionId: harness.sessionId, turnId: turn3.id, callId: 'call_plan_eval' },
        ),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
    );
  } finally {
    harness.cleanup();
  }
});

test('browser tools: back / forward / reload 已注册且不需域名授权', async () => {
  const harness = createHarness();
  try {
    harness.port.seedPage();
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    const context = { sessionId: harness.sessionId, turnId: harness.turnId, callId: 'call_nav' };

    // 三个都必须出现在给模型的 schema 里（缺一个就是「service 有、工具没有」）。
    const schemas = executor.getSchemas().map((s) => s.name as string);
    for (const name of ['browser_back', 'browser_forward', 'browser_reload']) {
      assert.equal(schemas.includes(name), true, `缺少工具：${name}`);
    }

    // 调用：落到 port 对应方法，且不需要审批（域内历史导航不算新域名访问）。
    for (const [name, expected] of [
      ['browser_back', 'goBack'],
      ['browser_forward', 'goForward'],
      ['browser_reload', 'reload'],
    ] as const) {
      await executor.executeTool(name, {}, context);
      assert.equal(
        harness.port.calls.includes(expected),
        true,
        `${name} 应调用 port.${expected}`,
      );
    }
    assert.equal(harness.requests.length, 0, '历史导航不应触发审批请求');
  } finally {
    harness.cleanup();
  }
});

test('browser_tab open：空白页不开授权，带 url 才走域名授权', async () => {
  const harness = createHarness(['approved']);
  try {
    harness.port.seedPage();
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    const context = {
      sessionId: harness.sessionId,
      turnId: harness.turnId,
      callId: 'call_tab_open',
    };

    // 空白页：不发起网络请求，不该弹授权。
    const blank = (await executor.executeTool(
      'browser_tab',
      { action: 'open' },
      context,
    )) as Record<string, unknown>;
    assert.equal((blank.page as { pageId: string }).pageId, 'page_new');
    assert.equal(harness.requests.length, 0, '空白页不应触发审批');
    assert.ok(harness.port.calls.includes('createTab:blank'));

    // 带 url：一次域名授权后才建页。
    const withUrl = (await executor.executeTool(
      'browser_tab',
      { action: 'open', url: 'https://example.com/next' },
      { ...context, callId: 'call_tab_open_url' },
    )) as Record<string, unknown>;
    assert.equal((withUrl.page as { pageId: string }).pageId, 'page_new');
    assert.equal(harness.requests.length, 1, '带 url 的 open 应请求一次授权');
    assert.ok(harness.port.calls.includes('createTab:https://example.com/next'));
  } finally {
    harness.cleanup();
  }
});

test('browser_tab close：必须给 pageId，关闭后返回剩余页签', async () => {
  const harness = createHarness();
  try {
    harness.port.seedPage();
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    const context = {
      sessionId: harness.sessionId,
      turnId: harness.turnId,
      callId: 'call_tab_close',
    };

    const missing = (await executor.executeTool(
      'browser_tab',
      { action: 'close' },
      context,
    )) as Record<string, unknown>;
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'VALIDATION_ERROR');

    const res = (await executor.executeTool(
      'browser_tab',
      { action: 'close', pageId: 'page_1' },
      context,
    )) as Record<string, unknown>;
    assert.equal(res.closed, true);
    assert.ok(harness.port.calls.includes('closeTab:page_1'));
    assert.equal(Array.isArray(res.pages), true);
  } finally {
    harness.cleanup();
  }
});

test('P1-A/P1-C：截图工具定义、审批后果卡与跨站未授权报错文案对齐多模态实情', async () => {
  const schemas = getToolSchemas({ browserAvailable: true });
  const shotSchema = schemas.find((s) => s.name === 'browser_screenshot');
  const fullShotSchema = schemas.find((s) => s.name === 'browser_full_screenshot');
  assert.ok(shotSchema);
  assert.ok(fullShotSchema);
  assert.equal(shotSchema.description.includes('截图内容不会自动进入你的上下文'), false);
  assert.equal(shotSchema.description.includes('PNG'), true);
  assert.equal(fullShotSchema.description.includes('PNG'), true);

  const harness = createHarness(['approved', 'approved']);
  try {
    harness.port.seedPage();
    const executor = createToolExecutor({ service: harness.service, browser: harness.port });
    const context = {
      sessionId: harness.sessionId,
      turnId: harness.turnId,
      callId: 'call_shot_consequence',
    };
    await executor.executeTool('browser_screenshot', {}, context);
    const shotReq = harness.requests.find((r) => r.action.toolName === 'browser_screenshot');
    assert.ok(shotReq);
    assert.equal(shotReq.consequence.includes('PNG'), true);

    harness.port.failNext = new Error('browser_navigation_unauthorized:https://other.example/docs');
    const blockedRes = (await executor.executeTool(
      'browser_click',
      { ref: 'e1' },
      { ...context, callId: 'call_nav_blocked' },
    )) as Record<string, unknown>;
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedRes.code, 'UNSUPPORTED');
    assert.equal(String(blockedRes.detail).includes('browser_navigation_unauthorized'), true);
    assert.equal(String(blockedRes.detail).includes('https://other.example/docs'), true);
    assert.equal(String(blockedRes.message).includes('browser_navigate'), true);
  } finally {
    harness.cleanup();
  }
});
