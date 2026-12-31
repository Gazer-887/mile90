import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import type { BrowserHostEvent } from '../../src/shared/browser.js';
import { DEFAULT_BROWSER_SETTINGS } from '../../src/shared/desktop.js';

const mockState = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;

  class FakeWebContents {
    private readonly listeners = new Map<string, Set<Listener>>();
    currentUrl = '';
    currentTitle = '';
    loading = false;
    destroyed = false;
    closed = false;
    userAgent = 'Mozilla/5.0 Electron/35.0.0 Chrome/130.0.0.0';
    navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => undefined,
      goForward: () => undefined,
    };
    debugger = {
      attached: false,
      isAttached: () => this.debugger.attached,
      attach: () => {
        this.debugger.attached = true;
      },
      detach: () => {
        this.debugger.attached = false;
      },
      sendCommand: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          state.onNextClick?.(this);
        }
        return {};
      },
    };

    on(event: string, listener: Listener): this {
      let set = this.listeners.get(event);
      if (!set) {
        set = new Set();
        this.listeners.set(event, set);
      }
      set.add(listener);
      return this;
    }
    once(event: string, listener: Listener): this {
      const wrapper: Listener = (...args: unknown[]) => {
        this.off(event, wrapper);
        listener(...args);
      };
      return this.on(event, wrapper);
    }
    off(event: string, listener: Listener): this {
      this.listeners.get(event)?.delete(listener);
      return this;
    }
    removeListener(event: string, listener: Listener): this {
      return this.off(event, listener);
    }
    emit(event: string, ...args: unknown[]): boolean {
      const set = this.listeners.get(event);
      if (!set || set.size === 0) return false;
      for (const listener of [...set]) {
        listener(...args);
      }
      return true;
    }
    getUserAgent(): string {
      return this.userAgent;
    }
    setUserAgent(ua: string): void {
      this.userAgent = ua;
    }
    getURL(): string {
      return this.currentUrl;
    }
    getTitle(): string {
      return this.currentTitle;
    }
    isLoading(): boolean {
      return this.loading;
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
    close(): void {
      this.closed = true;
      this.destroyed = true;
      this.emit('destroyed');
    }
    setZoomFactor(): void {}
    getZoomFactor(): number {
      return 1;
    }
    setWindowOpenHandler = vi.fn();
    enableDeviceEmulation(): void {}
    disableDeviceEmulation(): void {}
    sendInputEvent(): void {}
    async loadURL(url: string): Promise<void> {
      this.currentUrl = url;
      this.currentTitle = url;
      this.emit('did-navigate', {}, url);
      this.emit('did-finish-load');
    }
    async executeJavaScript(script: string): Promise<unknown> {
      if (script.includes('getBoundingClientRect') || script.includes('selector')) {
        return { ok: true, x: 10, y: 10, selector: 'a.target', label: 'link' };
      }
      return { ok: true, value: null };
    }
    triggerNavigation(nextUrl: string): boolean {
      let defaultPrevented = false;
      const event = {
        preventDefault: () => {
          defaultPrevented = true;
        },
      };
      this.emit('will-navigate', event, nextUrl);
      if (!defaultPrevented) {
        this.currentUrl = nextUrl;
        this.currentTitle = nextUrl;
        this.emit('did-navigate', {}, nextUrl);
      }
      return defaultPrevented;
    }
  }

  class FakeWebContentsView {
    webContents = new FakeWebContents();
    constructor() {
      state.views.push(this);
    }
    setBackgroundColor(): void {}
    setVisible(): void {}
    setBounds(): void {}
  }

  const state = {
    views: [] as FakeWebContentsView[],
    onNextClick: null as null | ((wc: FakeWebContents) => void),
    FakeWebContentsView,
    createFakeSession: () => ({
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setDevicePermissionHandler: vi.fn(),
      setDisplayMediaRequestHandler: vi.fn(),
      clearStorageData: vi.fn(async () => undefined),
      clearCache: vi.fn(async () => undefined),
      cookies: { get: vi.fn(async () => []) },
      webRequest: {
        onBeforeRequest: vi.fn(),
        onCompleted: vi.fn(),
      },
      on: vi.fn(),
      removeListener: vi.fn(),
    }),
  };
  return state;
});

vi.mock('electron', () => ({
  session: { fromPartition: vi.fn(() => mockState.createFakeSession()) },
  WebContentsView: mockState.FakeWebContentsView,
}));

import { BrowserService } from '../../src/main/browser-service.js';

describe('BrowserService 跨站 Agent 导航门禁 (P1-B)', () => {
  test('同域允许、未授权跨站拦截且抛错并发 navigation-blocked，授权或用户接管点击后放行', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-nav-gate-'));
    const events: BrowserHostEvent[] = [];
    mockState.views.length = 0;
    mockState.onNextClick = null;
    const browser = new BrowserService({
      dataDir,
      getWindow: () => null,
      emit: (event) => events.push(event),
      getSettings: () => ({
        toolCapabilities: {},
        browser: { ...DEFAULT_BROWSER_SETTINGS },
      }),
    });

    try {
      const page = await browser.createPage({
        paneId: 'pane_1',
        sessionId: 'sess_1',
        url: 'https://a.example/search',
      });
      const wc = mockState.views[0]!.webContents;
      browser.setAgentNavigationOwner(page.pageId, 'sess_1');

      // 1. 同域导航放行，click 正常成功
      let prevented = true;
      mockState.onNextClick = (targetWc) => {
        prevented = targetWc.triggerNavigation('https://a.example/item');
      };
      const sameOriginRes = await browser.click({
        pageId: page.pageId,
        target: { selector: 'a.same' },
      });
      expect(prevented).toBe(false);
      expect(sameOriginRes.ok).toBe(true);
      expect(sameOriginRes.url).toBe('https://a.example/item');

      // 2. 未授权跨站链接：拦截、发送 navigation-blocked（而非 popup-blocked），并让 click 显式失败
      events.length = 0;
      prevented = false;
      mockState.onNextClick = (targetWc) => {
        prevented = targetWc.triggerNavigation('https://b.example/target');
      };
      await expect(
        browser.click({ pageId: page.pageId, target: { selector: 'a.cross' } }),
      ).rejects.toThrow('browser_navigation_unauthorized:https://b.example/target');
      expect(prevented).toBe(true);
      expect(wc.getURL()).toBe('https://a.example/item');
      expect(events.some((e) => e.type === 'popup-blocked')).toBe(false);
      expect(events).toContainEqual({
        type: 'navigation-blocked',
        pageId: page.pageId,
        url: 'https://b.example/target',
        reason: 'unauthorized',
      });

      // 3. 授予目标域权限后，同一次会话内跨站 click 放行成功
      browser.grantDomain('sess_1', 'https://b.example');
      prevented = true;
      mockState.onNextClick = (targetWc) => {
        prevented = targetWc.triggerNavigation('https://b.example/target');
      };
      const grantedRes = await browser.click({
        pageId: page.pageId,
        target: { selector: 'a.cross' },
      });
      expect(prevented).toBe(false);
      expect(grantedRes.ok).toBe(true);
      expect(grantedRes.url).toBe('https://b.example/target');

      // 4. 用户原生左键点击清掉 agentNavigationOwner 后，任意跨域导航不再被 Agent 门禁拦截
      wc.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left' });
      const afterUserPrevented = wc.triggerNavigation('https://c.example/page');
      expect(afterUserPrevented).toBe(false);
      expect(wc.getURL()).toBe('https://c.example/page');
    } finally {
      mockState.onNextClick = null;
      await browser.dispose();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
