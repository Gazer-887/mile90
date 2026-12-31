import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { BrowserService } from '../../src/main/browser-service.js';
import { expect, test, vi } from 'vitest';
import { createContext, runInContext } from 'node:vm';
import { buildConfirmSubmitScript, buildSafeTemporaryLoginUrl, buildCheckActiveLoginFieldScript, buildFillVaultScript } from '../../src/main/browser-vault-fill.js';
import { BROWSER_PICKER_WORLD } from '../../src/main/browser-element-picker.js';
import { redactSecrets } from '../../src/core/provider/config.js';

const origin = 'https://demo.invalid';
const secret = { username: ' user ', password: ' pass ' };

test('临时地址剥离用户信息、查询与锚点', () => {
  expect(buildSafeTemporaryLoginUrl('https://a:b@demo.invalid/login?token=abc#one'))
    .toEqual({ url: origin + '/login', origin, strippedParams: true });
  expect(buildSafeTemporaryLoginUrl('http://demo.invalid')).toBeNull();
  expect(redactSecrets(' user  pass ', Object.values(secret))).toBe('[REDACTED][REDACTED]');
});

function fixture() {
  const click = vi.fn();
  class Input {
    attrs = new Map<string, string>();
    form = form;
    isConnected = true;
    dispatchEvent = vi.fn();
    constructor(public type: string, private raw = '') {}
    set value(v: string) { this.raw = v; }
    get value() { return this.raw; }
    matches = () => false;
    closest = () => null;
    getAttribute = (key: string) => this.attrs.get(key);
    setAttribute = (k: string, v: string) => this.attrs.set(k, v);
    getBoundingClientRect = () => ({ left: 10, top: 20, width: 30, height: 40 });
  }
  const form = { contains: () => true, querySelectorAll: (s: string): Input[] =>
    s.startsWith('button') ? [button] : s.startsWith('input[') ? passwords : fields };
  const button = Object.assign(new Input('submit'), { contains: (target: unknown) => target === button, click });
  const user = new Input('email'), pass = new Input('password');
  const fields = [user, pass], passwords = [pass];
  const location = { protocol: 'https:', origin };
  const doc = { ...form, activeElement: user, elementFromPoint: () => button };
  const win = { location };
  const context = createContext({ document: doc, location, window: Object.assign(win, { top: win }),
    Event, HTMLInputElement: Input, getComputedStyle: () => ({ visibility: 'visible' }) });
  const run = (code: string) => runInContext(code, context);
  const fill = (action: 'fill' | 'login') => run(buildFillVaultScript({ action, expectedOrigin: origin, secret }));
  return { user, pass, doc, run, fill, passwords, click };
}

test('仅识别焦点，不读值；双字段原样写入、标记且只返回坐标', () => {
  const f = fixture();
  const check = buildCheckActiveLoginFieldScript();
  expect(check).not.toContain('.value');
  expect(f.run(check).fieldKind).toBe('username');
  f.doc.activeElement = f.pass;
  expect(f.run(check).fieldKind).toBe('password');
  expect(f.fill('login')).toEqual({ ok: true, filledUsername: true, filledPassword: true, submitPoint: { x: 25, y: 40 } });
  expect(f.run(buildConfirmSubmitScript(25, 40))).toBe(true);
  expect(f.run(buildConfirmSubmitScript(25, 40))).toBe(false);
  expect(f.click).not.toHaveBeenCalled();
  expect([f.user.value, f.pass.value]).toEqual(Object.values(secret));
  for (const el of [f.user, f.pass]) {
    expect(el.getAttribute('data-jsll-sensitive-field')).toBe('1');
    expect(el.dispatchEvent.mock.calls.map(([e]) => e.type)).toEqual(['input', 'change']);
  }
  expect(f.fill('fill')).not.toHaveProperty('submitPoint');
});

test('拒绝多表单和可见挑战，拒绝时未写密码', () => {
  const f = fixture();
  f.passwords.push(Object.assign(Object.create(f.pass), { form: fixture().pass.form }));
  expect(f.fill('fill').reason).toBe('ambiguous_form');
  f.passwords.pop();
  f.user.setAttribute('autocomplete', 'one-time-code');
  expect(f.fill('login').reason).toBe('captcha_or_mfa_detected');
  expect(f.pass.value).toBe('');
});

test('悬停后目标被替换，不允许向新按钮派发点击', () => {
  const f = fixture();
  expect(f.fill('login').ok).toBe(true);
  f.doc.elementFromPoint = fixture().doc.elementFromPoint;
  expect(f.run(buildConfirmSubmitScript(25, 40))).toBe(false);
});

const electron = vi.hoisted(() => ({
  clearStorageData: vi.fn(), clearCache: vi.fn(), partition: vi.fn(), dispatch: vi.fn(),
  execute: vi.fn(), native: vi.fn(), mainWorld: vi.fn(),
}));
let pageTitle = 'Demo';
let pageUrl = origin;
const pageInstances: EventEmitter[] = [];
const completedHandlers: Array<(details: { method: string; url: string; statusCode: number; resourceType: string }) => void> = [];
vi.mock('electron', () => ({
  session: { fromPartition: (id: string) => {
    electron.partition(id);
    return { ...electron, setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(), setDisplayMediaRequestHandler: vi.fn(), on: vi.fn(), removeListener: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn(), onCompleted: (handler: never) => { completedHandlers.push(handler); } } };
  } },
  WebContentsView: class {
    setBackgroundColor = vi.fn();
    setVisible = vi.fn();
    webContents = Object.assign(new EventEmitter(), {
      getURL: () => pageUrl, getTitle: () => pageTitle, isLoading: () => false, isLoadingMainFrame: () => false,
      isDestroyed: () => false, close: vi.fn(), setWindowOpenHandler: vi.fn(), setZoomFactor: vi.fn(),
      executeJavaScriptInIsolatedWorld: electron.execute, executeJavaScript: electron.mainWorld,
      sendInputEvent: electron.native,
      debugger: { isAttached: () => true, sendCommand: electron.dispatch },
      loadURL: async (url: string) => { pageUrl = url; this.webContents.emit('did-navigate', {}, url); },
    });
    constructor() { pageInstances.push(this.webContents); }
  },
}));

test('浏览器宿主隔离、敏感期阻断、交还、单次派发与不确定结果不重试', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-fill-'));
  const browser = new BrowserService({ dataDir: dir, getWindow: () => null, emit: vi.fn() });
  try {
    const { pageId } = await browser.createEphemeralPage({ url: origin + '?ticket=once', sessionId: 's' });
    expect(electron.partition).toHaveBeenCalledWith('jsll-vault-temp-' + pageId);
    const input = { pageId, expectedOrigin: origin, expectedDocumentId: browser.getPageDocumentId(pageId)!, secret };
    const filled = { ok: true, filledUsername: true, filledPassword: true, submitPoint: { x: 1, y: 2 } };
    const gate = Promise.withResolvers<typeof filled>();
    electron.execute.mockReturnValueOnce(gate.promise);
    const pending = browser.fillVaultCredential({ ...input, action: 'fill' });
    await expect(browser.readNetwork({ pageId })).rejects.toThrow('browser_taken_over');
    await expect(browser.pickElement(pageId)).rejects.toThrow('browser_taken_over');
    gate.resolve(filled);
    expect(await pending).toMatchObject({ submitted: false, submitAttempts: 0, handedOver: true });
    expect(electron.dispatch).not.toHaveBeenCalled();
    for (const task of [browser.snapshot({ pageId }), browser.screenshot({ pageId, kind: 'full' }),
      browser.pdf({ pageId }), browser.readConsole({ pageId }), browser.readCookies({ pageId, includeValues: true }),
      browser.evaluate({ pageId, expression: '1' }), browser.captureDraft(pageId)])
      await expect(task).rejects.toThrow('browser_taken_over');
    browser.takeTakeoverSummary(pageId);
    expect(await browser.readNetwork({ pageId })).toEqual([]);
    electron.execute.mockResolvedValueOnce(filled).mockResolvedValueOnce(true);
    expect(await browser.fillVaultCredential({ ...input, action: 'login' })).toMatchObject({
      submitted: true, submitAttempts: 1, outcome: 'submitted_unverified', handedOver: true });
    expect(electron.dispatch.mock.calls.map(([, point]) => point.type)).toEqual(['mouseMoved', 'mousePressed', 'mouseReleased']);
    browser.takeTakeoverSummary(pageId);
    electron.execute.mockResolvedValueOnce(filled).mockResolvedValueOnce(true);
    electron.dispatch.mockResolvedValueOnce({}).mockRejectedValueOnce(Error('unknown'));
    expect(await browser.fillVaultCredential({ ...input, action: 'login' })).toMatchObject({
      ok: false, submitted: false, submitAttempts: 1, handedOver: true });
    expect(electron.native).not.toHaveBeenCalled();
    expect(browser.getPage(pageId)).toMatchObject({ takenOver: true });
    browser.setTakeover(pageId, false);
    expect(browser.getPage(pageId)).toMatchObject({ takenOver: false, vaultHandover: null });
    expect(await browser.readNetwork({ pageId })).toEqual([]);
    electron.execute.mockResolvedValueOnce(filled);
    expect(await browser.fillVaultCredential({ ...input, action: 'fill' })).toMatchObject({ handedOver: true, submitted: false });
    expect(browser.getPage(pageId)).toMatchObject({ takenOver: true, vaultHandover: 'filled' });
    browser.setTakeover(pageId, false);
    expect(await browser.readNetwork({ pageId })).toEqual([]);
    await browser.closePage(pageId);
    expect(electron.clearStorageData).toHaveBeenCalledOnce();
    expect(electron.clearCache).toHaveBeenCalledOnce();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('填写、确认与焦点识别只在独立隔离世界执行，主世界零执行且未确认不发点击', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-fill-world-'));
  const browser = new BrowserService({ dataDir: dir, getWindow: () => null, emit: vi.fn() });
  electron.execute.mockReset();
  electron.mainWorld.mockReset();
  electron.dispatch.mockReset();
  electron.native.mockReset();
  try {
    const { pageId } = await browser.createEphemeralPage({ url: origin, sessionId: 's' });
    const input = { pageId, expectedOrigin: origin, expectedDocumentId: browser.getPageDocumentId(pageId)!, secret };
    const filled = { ok: true, filledUsername: true, filledPassword: true, submitPoint: { x: 3, y: 4 } };
    electron.execute.mockResolvedValueOnce(filled).mockResolvedValueOnce(true);
    expect(await browser.fillVaultCredential({ ...input, action: 'login' })).toMatchObject({ ok: true, submitted: true });
    expect(electron.execute).toHaveBeenCalledTimes(2);
    for (const [worldId, scripts] of electron.execute.mock.calls) {
      expect(worldId).toBe(BROWSER_PICKER_WORLD + 1);
      expect(worldId).not.toBe(0);
      expect(JSON.stringify(scripts)).toContain('(() => {');
    }
    expect(electron.mainWorld).not.toHaveBeenCalled();
    browser.takeTakeoverSummary(pageId);
    electron.execute.mockReset();
    electron.dispatch.mockReset();
    electron.execute.mockResolvedValueOnce(filled).mockResolvedValueOnce(false);
    expect(await browser.fillVaultCredential({ ...input, action: 'login' }))
      .toMatchObject({ ok: false, submitted: false, handedOver: true, reason: 'target_changed' });
    expect(electron.dispatch.mock.calls.map(([, point]) => point.type)).toEqual(['mouseMoved']);
    expect(electron.native).not.toHaveBeenCalled();
  } finally {
    electron.execute.mockReset();
    electron.mainWorld.mockReset();
    electron.dispatch.mockReset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function snapshotFixture() {
  class Field {
    tagName = 'input';
    innerText = '';
    disabled = false;
    checked = false;
    readOnly = false;
    required = false;
    isContentEditable = false;
    selectedIndex = 0;
    options: unknown[] = [];
    autocomplete = '';
    value: string;
    private attrs = new Map<string, string>();
    constructor(attrs: Record<string, string>, value: string) {
      for (const [key, val] of Object.entries(attrs)) this.attrs.set(key, val);
      this.autocomplete = this.attrs.get('autocomplete') ?? '';
      this.value = value;
    }
    getAttribute = (key: string) => this.attrs.get(key) ?? null;
    setAttribute = (key: string, value: string) => { this.attrs.set(key, value); };
    hasAttribute = (key: string) => this.attrs.has(key);
    getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 30 });
  }
  const fields = [
    new Field({ type: 'password', placeholder: '密码' }, 'private-password'),
    new Field({ type: 'email', 'aria-label': '邮箱' }, 'long-secret-user@example.invalid'),
    new Field({ type: 'text', autocomplete: 'username', 'aria-label': '账号' }, 'long-secret-user'),
    new Field({ type: 'text', 'data-jsll-sensitive-field': '1', 'aria-label': '标记字段' }, 'marked-secret'),
    new Field({ type: 'text', 'aria-label': '备注' }, 'private-password and long-secret-user'),
  ];
  return {
    document: { querySelectorAll: () => fields, body: { innerText: '欢迎 long-secret-user 使用' } },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
  };
}

test('快照遮掩密码/用户名/邮箱/敏感标记字段，会话秘密覆盖标题、快照、求值、控制台与网络出口', async () => {
  const secretValues = ['long-secret-user', 'private-password'];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-fill-redact-'));
  const browser = new BrowserService({ dataDir: dir, getWindow: () => null, emit: vi.fn(),
    redactForSession: (id, text) => redactSecrets(text, id === 's' ? secretValues : []) });
  electron.mainWorld.mockReset();
  try {
    const { pageId } = await browser.createPage({ url: origin + '/login', sessionId: 's' });
    pageTitle = 'Account long-secret-user - Demo';
    await browser.navigate({ pageId, url: origin + '/u/long-secret-user' });
    expect(browser.getPage(pageId)?.title).toBe('Account [REDACTED] - Demo');
    electron.mainWorld.mockImplementationOnce(async (code: string) => runInContext(code, createContext(snapshotFixture())));
    const snapshot = await browser.snapshot({ pageId });
    expect(snapshot.nodes.map(node => node.value)).toEqual([
      '[已保护]', '[已保护]', '[已保护]', '[已保护]', '[REDACTED] and [REDACTED]',
    ]);
    expect(snapshot.text).toBe('欢迎 [REDACTED] 使用');
    expect(snapshot.title).toBe('Account [REDACTED] - Demo');
    expect(snapshot.url).toBe(origin + '/u/[REDACTED]');
    expect(JSON.stringify(snapshot)).not.toContain('long-secret-user');
    expect(JSON.stringify(snapshot)).not.toContain('private-password');
    electron.mainWorld.mockResolvedValueOnce({ ok: true,
      value: { email: 'long-secret-user@example.invalid', list: ['private-password'] } });
    const evaluated = await browser.evaluate({ pageId, expression: 'x' });
    expect(evaluated.value).toEqual({ email: '[REDACTED]@example.invalid', list: ['[REDACTED]'] });
    expect(evaluated.title).toBe('Account [REDACTED] - Demo');
    expect(evaluated.url).toBe(origin + '/u/[REDACTED]');
    const wc = pageInstances.at(-1)!;
    wc.emit('console-message', { message: 'console long-secret-user', level: 'info' });
    expect((await browser.readConsole({ pageId })).map(entry => entry.message)).toEqual(['console [REDACTED]']);
    completedHandlers.at(-1)!({ method: 'GET', url: origin + '/api/long-secret-user', statusCode: 200, resourceType: 'xhr' });
    expect((await browser.readNetwork({ pageId })).map(entry => entry.url)).toEqual([origin + '/api/[REDACTED]']);
  } finally {
    pageTitle = 'Demo';
    pageUrl = origin;
    electron.mainWorld.mockReset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('填写并登录后站点重定向保留 submitted 交还提示，仅显式交还后清除', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-fill-redir-'));
  const browser = new BrowserService({ dataDir: dir, getWindow: () => null, emit: vi.fn() });
  electron.execute.mockReset();
  electron.dispatch.mockReset();
  try {
    const { pageId } = await browser.createPage({ url: origin + '/login', sessionId: 's' });
    electron.execute
      .mockResolvedValueOnce({ ok: true, filledUsername: true, filledPassword: true, submitPoint: { x: 20, y: 20 } })
      .mockResolvedValueOnce(true);
    const filled = await browser.fillVaultCredential({
      pageId, expectedOrigin: origin, expectedDocumentId: browser.getPageDocumentId(pageId)!, action: 'login', secret,
    });
    expect(filled).toMatchObject({ ok: true, submitted: true, submitAttempts: 1, handedOver: true });
    expect(browser.getPage(pageId)).toMatchObject({ takenOver: true, vaultHandover: 'submitted' });
    const wc = pageInstances.at(-1)!;
    pageUrl = origin + '/dashboard';
    wc.emit('did-navigate', {}, pageUrl);
    expect(browser.getPage(pageId)).toMatchObject({ takenOver: true, vaultHandover: 'submitted' });
    browser.takeTakeoverSummary(pageId);
    expect(browser.getPage(pageId)).toMatchObject({ takenOver: false, vaultHandover: null });
  } finally {
    pageUrl = origin;
    electron.execute.mockReset();
    electron.dispatch.mockReset();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
