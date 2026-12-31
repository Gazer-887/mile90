import { expect, test, vi } from 'vitest';
import { UnsupportedBrowserPort, type BrowserPort } from '../../src/core/browser-port.js';
import { systemClock } from '../../src/core/clock.js';
import { approvalDenied } from '../../src/core/errors.js';
import { ExecutionGate } from '../../src/core/security/execution-gate.js';
import { browserDomainAllowed, createBrowserToolRuntime, runBrowserTool } from '../../src/core/tools/browser-tools.js';
import { createToolExecutor } from '../../src/core/tools/executor.js';
import { DEFAULT_BROWSER_SETTINGS } from '../../src/shared/desktop.js';
import type { BrowserPageSummary } from '../../src/shared/browser.js';
import { createIpcTestHarness } from '../host/ipc-test-harness.js';

function browserGate() {
  const harness = createIpcTestHarness();
  const session = harness.runtime.service.createSession({ workspaceRoot: harness.runtime.layout.defaultWorkspaceDir });
  return { harness, gate: new ExecutionGate({ service: harness.runtime.service }), session };
}

function emptyBrowser() {
  const page: BrowserPageSummary = {
    pageId: 'first-page', url: '', title: '', loading: false, canGoBack: false,
    canGoForward: false, active: true, takenOver: false, error: null, errorDetail: null,
  };
  const navigate = vi.fn<BrowserPort['navigate']>(async ({ pageId, url }) => ({
    pageId: pageId ?? '', url, title: 'Page', status: 200, loading: false,
  }));
  const snapshot = vi.fn<BrowserPort['snapshot']>(async ({ pageId }) => ({
    pageId: pageId ?? '', url: '', title: '', capturedAt: '', refsVersion: '1',
    nodes: [], text: '', truncated: false, injectionWarning: null,
  }));
  const createTab = vi.fn<BrowserPort['createTab']>(async () => page);
  const port = Object.assign(new UnsupportedBrowserPort(), { available: true, createTab, navigate, snapshot });
  return { port, createTab, navigate, snapshot };
}

test('没有活动页签时，导航在域名确认后开空白页并在同一次调用中导航', async () => {
  const { harness, gate, session } = browserGate();
  try {
    const { port, createTab, navigate } = emptyBrowser();
    const authorize = vi.spyOn(gate, 'authorizeBrowserDomain').mockImplementation(async () => {
      expect(createTab).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
      return { session, autoApproved: false };
    });
    const runtime = { port, gate, clock: systemClock, resolveWorkspaceRoot: () => session.workspaceRoot };
    const context = { sessionId: session.id, turnId: 'turn_browser', callId: 'call_browser' };
    const url = 'https://example.test/path';
    await expect(runBrowserTool(runtime, 'browser_navigate', { url }, context)).resolves.toMatchObject({
      pageId: 'first-page', url, untrusted: true,
    });
    expect(authorize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin: 'https://example.test' }));
    expect(createTab).toHaveBeenCalledExactlyOnceWith({ sessionId: session.id });
    expect(navigate).toHaveBeenCalledExactlyOnceWith({ pageId: 'first-page', url, timeoutMs: undefined });
  } finally {
    await harness.cleanupAsync();
  }
});

test('执行器在没有活动页时仍暴露浏览器工具，并完成同一调用内的首个快照', async () => {
  const { harness, gate, session } = browserGate();
  try {
    const { port, createTab } = emptyBrowser();
    const executor = createToolExecutor({ service: harness.runtime.service, gate, browser: port });
    expect(executor.getSchemas({ sessionId: session.id }).map(tool => tool.name)).toContain('browser_snapshot');
    await expect(executor.executeTool('browser_snapshot', {}, {
      sessionId: session.id, turnId: 'turn_browser', callId: 'call_browser',
    })).resolves.toMatchObject({ pageId: 'first-page', refs: [] });
    expect(createTab).toHaveBeenCalledOnce();
  } finally {
    await harness.cleanupAsync();
  }
});

test('空白页可以直接快照，失效页签和拒绝的域名不会新开页面', async () => {
  const { harness, gate, session } = browserGate();
  try {
    const { port, createTab, navigate, snapshot } = emptyBrowser();
    const authorize = vi.spyOn(gate, 'authorizeBrowserDomain').mockRejectedValue(approvalDenied('拒绝访问'));
    const runtime = { port, gate, clock: systemClock, resolveWorkspaceRoot: () => session.workspaceRoot };
    const context = { sessionId: session.id, turnId: 'turn_browser', callId: 'call_browser' };
    await expect(runBrowserTool(runtime, 'browser_snapshot', { pageId: 'old-page' }, context))
      .rejects.toMatchObject({ detail: 'browser_no_page' });
    await expect(runBrowserTool(runtime, 'browser_navigate', { url: 'file:///test.html' }, context))
      .rejects.toMatchObject({ detail: 'browser_blocked_scheme' });
    expect(authorize).not.toHaveBeenCalled();
    await expect(runBrowserTool(runtime, 'browser_navigate', { url: 'https://example.test' }, context))
      .rejects.toMatchObject({ code: 'APPROVAL_DENIED' });
    expect(createTab).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    expect(authorize).toHaveBeenCalledTimes(1);
    await expect(runBrowserTool(runtime, 'browser_snapshot', {}, context))
      .resolves.toMatchObject({ pageId: 'first-page', refs: [] });
    expect(createTab).toHaveBeenCalledExactlyOnceWith({ sessionId: session.id });
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pageId: 'first-page' }));
  } finally {
    await harness.cleanupAsync();
  }
});

test('旁路对话使用父会话浏览器，导航继续使用旁路会话的授权', async () => {
  const { harness, gate, session } = browserGate();
  try {
    const side = harness.runtime.storage.createSession({
      kind: 'side', parentSessionId: session.id, workspaceRoot: session.workspaceRoot,
    });
    const { port, createTab, navigate } = emptyBrowser();
    const page: BrowserPageSummary = {
      pageId: 'shared-page', url: 'https://example.test', title: 'Shared',
      loading: false, canGoBack: false, canGoForward: false, active: true, takenOver: false, error: null, errorDetail: null,
    };
    const listTabs = vi.fn((owner?: string) => owner === session.id ? [page] : []);
    Object.assign(port, { listTabs });
    const approve = vi.spyOn(gate, 'authorizeBrowserDomain').mockResolvedValue({ session: side, autoApproved: false });
    const runtime = createBrowserToolRuntime({ gate, service: harness.runtime.service }, () => port);
    await expect(runBrowserTool(runtime, 'browser_navigate', { url: 'https://other.test' }, {
      sessionId: side.id, turnId: 'turn_browser', callId: 'call_side_browser',
    })).resolves.toMatchObject({ pageId: 'shared-page' });
    expect(listTabs).toHaveBeenCalledWith(session.id);
    expect(approve).toHaveBeenCalledWith(expect.objectContaining({ sessionId: side.id }));
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ pageId: 'shared-page' }));
    expect(createTab).not.toHaveBeenCalled();
  } finally {
    await harness.cleanupAsync();
  }
});

test('智能体域名规则按主机匹配，禁止规则优先', () => {
  const settings = { ...DEFAULT_BROWSER_SETTINGS, allowlistDomains: ['*.example.test'], blocklistDomains: ['private.example.test'] };
  expect(browserDomainAllowed('https://app.example.test:8443/docs', settings)).toBe(true);
  expect(browserDomainAllowed('https://private.example.test', settings)).toBe(false);
  expect(browserDomainAllowed('https://example.test.evil.test', settings)).toBe(false);
  expect(browserDomainAllowed('https://notexample.test', settings)).toBe(false);
});
