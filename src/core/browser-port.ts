/**
 * 浏览器端口：核心工具层与宿主实现之间的唯一契约。
 *
 * 为什么放在 core 而不是 host：`core/tools/browser-tools.ts` 必须能在纯 Node（CLI、单测）
 * 环境下编译与测试，不能 import Electron。宿主（主进程）提供实现，CLI/测试提供空实现。
 *
 * 安全边界（实现方必须自己保证）：
 * - 只允许 http/https 导航，其余协议一律拒绝并返回 `browser_blocked_scheme`；
 * - 页面内容视为不可信数据，不得被解释为指令；工具结果由调用方加来源标记；
 * - 任何触达 Node/本地文件的能力都不在本端口暴露（eval 只在页面上下文执行）。
 */

import type { BrowserVaultFillResult } from '../shared/vault.js';
import type {
  BrowserAnnotation,
  BrowserCaptureKind,
  BrowserConsoleEntry,
  BrowserCookieEntry,
  BrowserNetworkEntry,
  BrowserPageId,
  BrowserPageSummary,
  BrowserSnapshot,
  BrowserTarget,
  BrowserWaitCondition,
} from '../shared/browser.js';

export interface BrowserNavigateResult {
  pageId: BrowserPageId;
  url: string;
  title: string;
  status: number | null;
  /** 页面是否仍在加载（超时未完成时为 true，但导航本身已发出）。 */
  loading: boolean;
}

export interface BrowserActionResult {
  pageId: BrowserPageId;
  ok: boolean;
  /** 人类可读的动作描述，用于工具结果与审计。 */
  detail: string;
  url: string;
  title: string;
}

export interface BrowserScreenshotResult {
  pageId: BrowserPageId;
  /** 落盘绝对路径（数据目录内）。 */
  path: string;
  name: string;
  width: number;
  height: number;
  sizeBytes: number;
  sha256: string;
  url: string;
  title: string;
  createdAt: string;
}

export interface BrowserPageCreateOptions {
  ephemeral?: boolean;
  paneId?: string;
  /** 初始地址；缺省为空白页。 */
  url?: string;
  /** 归属会话：用于域名级授权隔离与接管摘要。 */
  sessionId?: string | null;
}

export interface BrowserPort {
  getPageSessionId?(pageId: BrowserPageId): string | null;
  createEphemeralPage?(input: { paneId?: string; sessionId?: string | null; url: string }): Promise<BrowserPageSummary>;
  fillVaultCredential?(input: {
    pageId: BrowserPageId; expectedOrigin: string; expectedDocumentId: string; action: 'fill' | 'login';
    isStillAuthorized?: () => boolean;
    secret: { username: string; password: string };
    targets?: { username?: BrowserTarget; password?: BrowserTarget; submit?: BrowserTarget };
  }): Promise<BrowserVaultFillResult>;
  markVaultHandover?(pageId: BrowserPageId, reason: 'filled' | 'submitted' | 'reentry'): void;
  /** 宿主是否具备浏览器能力（Electron 主进程才为 true）。 */
  readonly available: boolean;

  listPages(): BrowserPageSummary[];
  getPageDocumentId?(pageId: BrowserPageId): string | null;
  getPage(pageId: BrowserPageId): BrowserPageSummary | null;
  /** 当前可见（激活）页签；没有页签时为 null。 */
  getActivePage(): BrowserPageSummary | null;
  /** 把某页设为 Agent 默认作用页（工作台可见页签切换时调用）。 */
  activatePage(pageId: BrowserPageId): BrowserPageSummary;

  navigate(input: { pageId?: BrowserPageId; url: string; timeoutMs?: number }): Promise<BrowserNavigateResult>;
  goBack(pageId?: BrowserPageId): Promise<BrowserNavigateResult>;
  goForward(pageId?: BrowserPageId): Promise<BrowserNavigateResult>;
  reload(pageId?: BrowserPageId): Promise<BrowserNavigateResult>;

  snapshot(input: {
    pageId?: BrowserPageId;
    maxNodes?: number;
    includeText?: boolean;
  }): Promise<BrowserSnapshot>;

  screenshot(input: {
    pageId?: BrowserPageId;
    kind: BrowserCaptureKind;
    annotations?: BrowserAnnotation[];
  }): Promise<BrowserScreenshotResult>;

  pdf(input: { pageId?: BrowserPageId }): Promise<{
    pageId: BrowserPageId;
    path: string;
    name: string;
    sizeBytes: number;
    url: string;
    title: string;
  }>;

  click(input: {
    pageId?: BrowserPageId;
    target: BrowserTarget;
  }): Promise<BrowserActionResult>;

  type(input: {
    pageId?: BrowserPageId;
    target: BrowserTarget;
    text: string;
    /** true = 先清空再输入（fill）；false = 追加（type）。 */
    replace?: boolean;
    /** 输入完成后是否按 Enter 提交（表单提交类动作，需逐次批准）。 */
    submit?: boolean;
    sensitive?: boolean;
  }): Promise<BrowserActionResult>;

  select(input: {
    pageId?: BrowserPageId;
    target: BrowserTarget;
    value: string;
  }): Promise<BrowserActionResult>;

  check(input: {
    pageId?: BrowserPageId;
    target: BrowserTarget;
    checked: boolean;
  }): Promise<BrowserActionResult>;

  scroll(input: {
    pageId?: BrowserPageId;
    direction: 'up' | 'down' | 'top' | 'bottom';
    amount?: number;
  }): Promise<BrowserActionResult>;

  hover(input: { pageId?: BrowserPageId; target: BrowserTarget }): Promise<BrowserActionResult>;
  focus(input: { pageId?: BrowserPageId; target: BrowserTarget }): Promise<BrowserActionResult>;
  keypress(input: {
    pageId?: BrowserPageId;
    key: string;
  }): Promise<BrowserActionResult>;

  upload(input: {
    pageId?: BrowserPageId;
    target: BrowserTarget;
    filePaths: string[];
  }): Promise<BrowserActionResult>;

  wait(input: {
    pageId?: BrowserPageId;
    condition: BrowserWaitCondition;
    timeoutMs?: number;
  }): Promise<BrowserActionResult>;

  listTabs(): BrowserPageSummary[];
  switchTab(input: { pageId: BrowserPageId }): Promise<BrowserActionResult>;
  /**
   * 新开一个页签（Agent 用）。归属会话由宿主按调用方补齐；
   * 不传 url 时开空白页，空白页不发起网络请求，所以不走域名授权。
   */
  createTab(input: {
    url?: string;
    sessionId?: string | null;
  }): Promise<BrowserPageSummary>;
  /** 关闭页签；关掉最后一页时返回 closed=true 且没有活动页。 */
  closeTab(input: { pageId: BrowserPageId }): Promise<{ closed: boolean }>;

  readConsole(input: { pageId?: BrowserPageId; limit?: number }): Promise<BrowserConsoleEntry[]>;
  readNetwork(input: { pageId?: BrowserPageId; limit?: number }): Promise<BrowserNetworkEntry[]>;
  readCookies(input: { pageId?: BrowserPageId; includeValues: boolean }): Promise<BrowserCookieEntry[]>;

  /** 在页面上下文执行表达式；宿主必须在调用前完成逐次审批。 */
  evaluate(input: {
    pageId?: BrowserPageId;
    expression: string;
  }): Promise<{ pageId: BrowserPageId; value: unknown; url: string; title: string }>;

  /** 用户接管：接管期间 Agent 动作一律被拒并记录。 */
  setTakeover(pageId: BrowserPageId, active: boolean): void;
  isTakenOver(pageId: BrowserPageId): boolean;
  /** 取出并清空某页的接管摘要。 */
  takeTakeoverSummary(pageId: BrowserPageId): {
    startedAt: string;
    endedAt: string;
    navigations: Array<{ url: string; at: string }>;
    blockedAgentActions: string[];
    title: string;
    url: string;
  } | null;

  /** 域名级授权（会话维度）：批准一次后同域内的常规交互放行。 */
  hasDomainGrant(sessionId: string, origin: string): boolean;
  grantDomain(sessionId: string, origin: string): void;
  revokeDomainGrants(sessionId: string): void;
  /** 高危动作（上传/下载/表单提交/eval）的逐次授权：只对单次动作有效。 */
  consumeSensitiveGrant(sessionId: string, origin: string, action: string): boolean;
  grantSensitiveOnce(sessionId: string, origin: string, action: string): void;

  /** 宿主生命周期：关闭全部页面并清理分区数据。 */
  dispose(): Promise<void>;
}

/** CLI 与单测环境的空实现：所有动作明确不可用，不伪造成功。 */
export class UnsupportedBrowserPort implements BrowserPort {
  readonly available = false;

  listPages(): BrowserPageSummary[] {
    return [];
  }
  getPage(): BrowserPageSummary | null {
    return null;
  }
  getActivePage(): BrowserPageSummary | null {
    return null;
  }
  activatePage(): BrowserPageSummary {
    throw new Error('browser_unsupported');
  }
  async navigate(): Promise<BrowserNavigateResult> {
    throw new Error('browser_unsupported');
  }
  async goBack(): Promise<BrowserNavigateResult> {
    throw new Error('browser_unsupported');
  }
  async goForward(): Promise<BrowserNavigateResult> {
    throw new Error('browser_unsupported');
  }
  async reload(): Promise<BrowserNavigateResult> {
    throw new Error('browser_unsupported');
  }
  async snapshot(): Promise<BrowserSnapshot> {
    throw new Error('browser_unsupported');
  }
  async screenshot(): Promise<BrowserScreenshotResult> {
    throw new Error('browser_unsupported');
  }
  async pdf(): Promise<{
    pageId: BrowserPageId;
    path: string;
    name: string;
    sizeBytes: number;
    url: string;
    title: string;
  }> {
    throw new Error('browser_unsupported');
  }
  async click(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  async type(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  async select(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  async check(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  async scroll(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  async hover(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  async focus(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  async keypress(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  async upload(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  async wait(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  listTabs(): BrowserPageSummary[] {
    return [];
  }
  async switchTab(): Promise<BrowserActionResult> {
    throw new Error('browser_unsupported');
  }
  async createTab(): Promise<BrowserPageSummary> {
    throw new Error('browser_unsupported');
  }
  async closeTab(): Promise<{ closed: boolean }> {
    throw new Error('browser_unsupported');
  }
  async readConsole(): Promise<BrowserConsoleEntry[]> {
    return [];
  }
  async readNetwork(): Promise<BrowserNetworkEntry[]> {
    return [];
  }
  async readCookies(): Promise<BrowserCookieEntry[]> {
    return [];
  }
  async evaluate(): Promise<{
    pageId: BrowserPageId;
    value: unknown;
    url: string;
    title: string;
  }> {
    throw new Error('browser_unsupported');
  }
  setTakeover(): void {
    // no-op
  }
  isTakenOver(): boolean {
    return false;
  }
  takeTakeoverSummary(): null {
    return null;
  }
  hasDomainGrant(): boolean {
    return false;
  }
  grantDomain(): void {
    // no-op
  }
  revokeDomainGrants(): void {
    // no-op
  }
  consumeSensitiveGrant(): boolean {
    return false;
  }
  grantSensitiveOnce(): void {
    // no-op
  }
  async dispose(): Promise<void> {
    // no-op
  }
}
