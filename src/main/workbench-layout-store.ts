import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validationError } from '../core/errors.js';
import { t } from '../shared/i18n/index.js';
import {
  MAX_DETACHED_CONVERSATIONS,
  MAX_TAB_PATH_LENGTH,
  MAX_TAB_TITLE_LENGTH,
  MAX_WORKBENCH_TABS,
  createEmptyWorkbenchLayout,
  isWorkbenchPane,
  isWorkbenchTabId,
  isWorkbenchTabKind,
  isWorkbenchWindowId,
  remapWorkbenchFilePath,
  sanitizeWindowBounds,
  workbenchRenamePathKey,
  type DetachedConversationWindowState,
  type DetachedWindowState,
  type WorkbenchAddTabInput,
  type WorkbenchFileRename,
  type WorkbenchLayoutCommand,
  type WorkbenchLayoutSnapshot,
  type WorkbenchMainLayout,
  type WorkbenchPane,
  type WorkbenchTabState,
  type WindowBounds,
  workbenchTabTitle,
} from '../shared/workbench-window.js';

/**
 * 工作台窗口布局的唯一状态源。
 *
 * 为什么放在主进程：每个拖出的页签都是独立 BrowserWindow（独立渲染进程），
 * 渲染层各存一份布局必然出现「主窗以为页签在、拖出窗以为页签不在」的漂移。
 * 这里只处理纯状态与持久化，不碰 Electron；窗口的创建/销毁由 WindowRegistry 依效果执行。
 */

/** 主进程要执行的外部动作；状态变更本身已在这里完成。 */
export type WorkbenchLayoutEffect =
  | { type: 'create-detached'; record: DetachedWindowState }
  | { type: 'close-detached'; windowId: string }
  | { type: 'focus-window'; windowId: string }
  | { type: 'focus-main' }
  | { type: 'close-pty'; ptyId: string };

export interface WorkbenchLayoutTransition {
  snapshot: WorkbenchLayoutSnapshot;
  effects: WorkbenchLayoutEffect[];
  changed: boolean;
}

export interface WorkbenchLayoutStoreOptions {
  /** 布局 JSON 落盘路径；null = 纯内存（测试或宿主未提供数据目录）。 */
  filePath: string | null;
  /** 生成页签 id；测试注入可预测实现。 */
  newTabId?: (kind: string) => string;
  /** 生成窗口 id。 */
  newWindowId?: () => string;
  /**
   * 会话是否存在。拖出前必须核实：会话不存在时创建的独立窗口没有工作区可读，
   * 只会变成关不掉的幽灵窗口。
   */
  sessionExists?: (sessionId: string) => boolean;
  conversationSessionExists?: (sessionId: string) => boolean;
  /** 读盘/写盘异常只记录不中断（布局丢失不应阻断应用启动）。 */
  onError?: (err: unknown) => void;
}

export interface NormalizeLayoutOptions {
  sessionExists?: (sessionId: string) => boolean;
  conversationSessionExists?: (sessionId: string) => boolean;
}

const LAYOUT_FILE_VERSION = 1;

function randomSuffix(): string {
  return crypto.randomBytes(4).toString('hex');
}

function defaultTabId(kind: string): string {
  return `tab_${kind}_${Date.now().toString(36)}_${randomSuffix()}`;
}

function defaultWindowId(): string {
  return `win_${crypto.randomUUID().replace(/-/g, '')}`;
}

function clampTitle(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, MAX_TAB_TITLE_LENGTH);
}

function sanitizePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_TAB_PATH_LENGTH);
}

function sanitizeId(raw: unknown): string | null {
  return typeof raw === 'string' && isWorkbenchTabId(raw) ? raw : null;
}

function isEphemeralLocalPreviewUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const lower = url.toLowerCase();
  return (
    lower.startsWith('http://127.0.0.1:') ||
    lower.startsWith('http://localhost:') ||
    lower.startsWith('jiushililu-media://')
  );
}

function sanitizeInitialUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().slice(0, 4096);
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * 页签被拖出或关闭时，在同一分栏的剩余「在位（未拖出）」页签里选相邻项作为新的激活页签。
 */
function pickNearestDockedTabId(
  tabs: readonly WorkbenchTabState[],
  pane: WorkbenchPane,
  leavingTabId: string,
): string | null {
  const dockedWithLeaving = tabs.filter(
    (t) => t.pane === pane && (!t.detachedWindowId || t.id === leavingTabId),
  );
  const leavingIdx = dockedWithLeaving.findIndex((t) => t.id === leavingTabId);
  const remaining = dockedWithLeaving.filter(
    (t) => t.id !== leavingTabId && !t.detachedWindowId,
  );
  if (remaining.length === 0) return null;
  if (leavingIdx < 0) return remaining[0]?.id ?? null;
  return remaining[Math.min(leavingIdx, remaining.length - 1)]?.id ?? null;
}


/**
 * 把任意来源（磁盘、IPC）的布局收敛成合法快照。
 *
 * 收敛规则即「幽灵收敛」：页签指向不存在的窗口、窗口指向不存在的页签、
 * 页签指向不存在的会话，一律清除；PTY 不跨进程存活，启动时全部清空。
 */
export function normalizeWorkbenchLayout(
  raw: unknown,
  options: NormalizeLayoutOptions = {},
): WorkbenchLayoutSnapshot {
  const base = createEmptyWorkbenchLayout();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return base;
  }
  const rec = raw as Record<string, unknown>;
  const mainRaw =
    typeof rec.main === 'object' && rec.main !== null && !Array.isArray(rec.main)
      ? (rec.main as Record<string, unknown>)
      : {};

  const tabs: WorkbenchTabState[] = [];
  const seenIds = new Set<string>();
  const rawTabs = Array.isArray(mainRaw.tabs) ? mainRaw.tabs : [];
  for (const entry of rawTabs) {
    if (tabs.length >= MAX_WORKBENCH_TABS) break;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const tab = entry as Record<string, unknown>;
    const id = sanitizeId(tab.id);
    if (!id || seenIds.has(id)) continue;
    if (!isWorkbenchTabKind(tab.kind)) continue;
    const pane: WorkbenchPane = isWorkbenchPane(tab.pane) ? tab.pane : 'primary';
    seenIds.add(id);
    const restoredInitialUrl = sanitizeInitialUrl(tab.initialUrl);
    const initialUrl = isEphemeralLocalPreviewUrl(restoredInitialUrl)
      ? null
      : restoredInitialUrl;
    const initialUrlNonce =
      typeof tab.initialUrlNonce === 'number' &&
      Number.isFinite(tab.initialUrlNonce) &&
      tab.initialUrlNonce >= 0
        ? Math.trunc(tab.initialUrlNonce)
        : undefined;
    tabs.push({
      id,
      kind: tab.kind,
      title: tab.kind === 'side-chat' && tab.title === '侧边对话 /btw'
        ? workbenchTabTitle(tab.kind)
        : clampTitle(tab.title, workbenchTabTitle(tab.kind)),
      pane,
      selectedFilePath: sanitizePath(tab.selectedFilePath),
      ...(tab.selectedChangeId !== undefined ? { selectedChangeId: sanitizeId(tab.selectedChangeId) } : {}),
      selectedTurnId: sanitizeId(tab.selectedTurnId),
      selectedSubagentRunId: sanitizeId(tab.selectedSubagentRunId),
      selectedSubagentSessionId:
        typeof tab.selectedSubagentSessionId === 'string' && tab.selectedSubagentSessionId.trim()
          ? tab.selectedSubagentSessionId.trim().slice(0, 128)
          : null,
      selectedPluginId:
        typeof tab.selectedPluginId === 'string' && tab.selectedPluginId.trim()
          ? tab.selectedPluginId.trim().slice(0, 128)
          : null,
      selectedSlotId:
        typeof tab.selectedSlotId === 'string' && tab.selectedSlotId.trim()
          ? tab.selectedSlotId.trim().slice(0, 128)
          : null,
      // 页签归属会话：null = 跟随主会话（侧边对话打开的文件带自己的会话 id）。
      sessionId:
        typeof tab.sessionId === 'string' && tab.sessionId.trim()
          ? tab.sessionId.trim().slice(0, 128)
          : null,
      ptyId: null,
      dirty: false,
      detachedWindowId:
        typeof tab.detachedWindowId === 'string' &&
        isWorkbenchWindowId(tab.detachedWindowId) &&
        tab.detachedWindowId !== 'main'
          ? tab.detachedWindowId
          : null,
      ...(initialUrl !== null ? { initialUrl } : {}),
      ...(initialUrlNonce !== undefined ? { initialUrlNonce } : {}),
    });
  }

  const detached: DetachedWindowState[] = [];
  const seenWindows = new Set<string>();
  const rawDetached = Array.isArray(rec.detached) ? rec.detached : [];
  for (const entry of rawDetached) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const windowId = item.windowId;
    if (typeof windowId !== 'string' || !isWorkbenchWindowId(windowId) || windowId === 'main') {
      continue;
    }
    if (seenWindows.has(windowId)) continue;
    const tabId = sanitizeId(item.tabId);
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId.trim() : '';
    if (!tabId || !sessionId) continue;
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) continue;
    if (tab.detachedWindowId !== windowId) continue;
    if (options.sessionExists && !options.sessionExists(sessionId)) continue;
    seenWindows.add(windowId);
    detached.push({
      windowId,
      tabId,
      sessionId,
      bounds: sanitizeWindowBounds(item.bounds),
      maximized: item.maximized === true,
    });
  }

  // 页签上的 detachedWindowId 必须与窗口记录一一对应，否则回嵌按钮会指向不存在的窗口。
  for (const tab of tabs) {
    if (tab.detachedWindowId && !seenWindows.has(tab.detachedWindowId)) {
      tab.detachedWindowId = null;
    }
  }
  for (const tab of tabs) {
    if (tab.detachedWindowId) continue;
    // 同一页签只能被一个窗口承载。
    const dup = detached.findIndex((d) => d.tabId === tab.id);
    if (dup >= 0) detached.splice(dup, 1);
  }
  for (const record of detached) {
    const tab = tabs.find((t) => t.id === record.tabId);
    if (!tab) continue;
    tab.detachedWindowId = record.windowId;
  }

  const detachedConversations: DetachedConversationWindowState[] = [];
  const seenConversationWindows = new Set<string>();
  const seenConversationSessions = new Set<string>();
  const checkConversation = options.conversationSessionExists ?? options.sessionExists;
  for (const entry of Array.isArray(rec.detachedConversations) ? rec.detachedConversations : []) {
    if (detachedConversations.length >= MAX_DETACHED_CONVERSATIONS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const windowId = item.windowId;
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId.trim() : '';
    if (!isWorkbenchWindowId(windowId) || windowId === 'main' || seenWindows.has(windowId) ||
        seenConversationWindows.has(windowId) || !sessionId || sessionId.length > 128 ||
        seenConversationSessions.has(sessionId) || (checkConversation && !checkConversation(sessionId))) continue;
    seenConversationWindows.add(windowId);
    seenConversationSessions.add(sessionId);
    detachedConversations.push({
      windowId, sessionId, bounds: sanitizeWindowBounds(item.bounds), maximized: item.maximized === true,
    });
  }

  const sessionIdRaw = typeof mainRaw.sessionId === 'string' ? mainRaw.sessionId.trim() : '';
  const sessionId =
    sessionIdRaw && (!options.sessionExists || options.sessionExists(sessionIdRaw))
      ? sessionIdRaw
      : null;

  const primaryDockedIds = new Set(
    tabs.filter((t) => t.pane === 'primary' && !t.detachedWindowId).map((t) => t.id),
  );
  const secondaryDockedIds = new Set(
    tabs.filter((t) => t.pane === 'secondary' && !t.detachedWindowId).map((t) => t.id),
  );
  const secondaryIds = new Set(tabs.filter((t) => t.pane === 'secondary').map((t) => t.id));
  const activePrimaryRaw = sanitizeId(mainRaw.activePrimaryTabId);
  const activeSecondaryRaw = sanitizeId(mainRaw.activeSecondaryTabId);

  const main: WorkbenchMainLayout = {
    open: Boolean(mainRaw.open) && tabs.length > 0,
    fullscreen: Boolean(mainRaw.fullscreen) && Boolean(mainRaw.open) && tabs.length > 0,
    split: Boolean(mainRaw.split) && secondaryIds.size > 0,
    sessionId,
    activePrimaryTabId:
      activePrimaryRaw && primaryDockedIds.has(activePrimaryRaw)
        ? activePrimaryRaw
        : (tabs.find((t) => t.pane === 'primary' && !t.detachedWindowId)?.id ?? null),
    activeSecondaryTabId:
      activeSecondaryRaw && secondaryDockedIds.has(activeSecondaryRaw)
        ? activeSecondaryRaw
        : (tabs.find((t) => t.pane === 'secondary' && !t.detachedWindowId)?.id ?? null),
    tabs,
  };

  return {
    revision: 0,
    mainBounds: sanitizeWindowBounds(rec.mainBounds),
    mainMaximized: rec.mainMaximized === true,
    main,
    detached,
    detachedConversations,
  };
}

export class WorkbenchLayoutStore {
  private snapshot: WorkbenchLayoutSnapshot = createEmptyWorkbenchLayout();
  private revision = 0;
  private readonly filePath: string | null;
  private readonly newTabId: (kind: string) => string;
  private readonly newWindowId: () => string;
  private readonly sessionExists?: (sessionId: string) => boolean;
  private readonly conversationSessionExists?: (sessionId: string) => boolean;
  private readonly onError: (err: unknown) => void;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(options: WorkbenchLayoutStoreOptions) {
    this.filePath = options.filePath;
    this.newTabId = options.newTabId ?? defaultTabId;
    this.newWindowId = options.newWindowId ?? defaultWindowId;
    this.sessionExists = options.sessionExists;
    this.conversationSessionExists = options.conversationSessionExists;
    this.onError = options.onError ?? (() => {});
  }

  /** 读盘并收敛；文件缺失、损坏或版本不符时退回空布局。 */
  load(options: NormalizeLayoutOptions = {}): WorkbenchLayoutSnapshot {
    let raw: unknown = null;
    if (this.filePath) {
      try {
        if (fs.existsSync(this.filePath)) {
          const text = fs.readFileSync(this.filePath, 'utf8');
          const parsed = JSON.parse(text) as unknown;
          if (
            typeof parsed === 'object' &&
            parsed !== null &&
            !Array.isArray(parsed) &&
            (parsed as Record<string, unknown>).version === LAYOUT_FILE_VERSION
          ) {
            raw = (parsed as Record<string, unknown>).layout;
          }
        }
      } catch (err) {
        this.onError(err);
      }
    }
    this.snapshot = normalizeWorkbenchLayout(raw, {
      sessionExists: options.sessionExists ?? this.sessionExists,
      conversationSessionExists: options.conversationSessionExists ?? this.conversationSessionExists,
    });
    this.revision = 1;
    this.snapshot.revision = this.revision;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const layout = raw as Record<string, unknown>;
      const main = layout.main;
      const droppedSession = main && typeof main === 'object' && 'sessionId' in main &&
        main.sessionId && !this.snapshot.main.sessionId;
      const droppedTabWindow = Array.isArray(layout.detached) && layout.detached.length > this.snapshot.detached.length;
      const conversations = layout.detachedConversations;
      const droppedConversation = conversations !== undefined &&
        (!Array.isArray(conversations) || conversations.length !== this.snapshot.detachedConversations?.length);
      if (droppedSession || droppedTabWindow || droppedConversation) this.flush();
    }
    return this.getSnapshot();
  }

  getSnapshot(): WorkbenchLayoutSnapshot {
    return structuredClone(this.snapshot);
  }

  getMainBounds(): WindowBounds | null {
    return this.snapshot.mainBounds;
  }

  renameFilePaths(rename: WorkbenchFileRename): readonly string[] {
    const editors = this.snapshot.main.tabs.filter(tab => tab.kind === 'editor' && tab.selectedFilePath !== null);
    const reverse = { ...rename, fromPath: rename.toPath, toPath: rename.fromPath };
    const occupiedTargets = new Map<string, string>();
    for (const tab of editors) {
      const filePath = tab.selectedFilePath;
      if (filePath && !remapWorkbenchFilePath(filePath, rename) && remapWorkbenchFilePath(filePath, reverse)) {
        occupiedTargets.set(workbenchRenamePathKey(filePath, rename), filePath);
      }
    }
    for (const tab of editors) {
      const filePath = tab.selectedFilePath;
      if (!filePath) continue;
      const newPath = remapWorkbenchFilePath(filePath, rename);
      if (!newPath || filePath === newPath || occupiedTargets.has(workbenchRenamePathKey(newPath, rename))) continue;
      tab.selectedFilePath = newPath;
      tab.title = clampTitle(path.basename(newPath), workbenchTabTitle(tab.kind));
    }
    // 活动路径即使没变，内层文件和跨会话缓冲仍可能需要处理本次改名。
    this.bump();
    return [...occupiedTargets.values()];
  }

  getMainMaximized(): boolean {
    return this.snapshot.mainMaximized === true;
  }

  setMainBounds(bounds: WindowBounds | null, maximized?: boolean): void {
    this.snapshot.mainBounds = bounds ? sanitizeWindowBounds(bounds) : null;
    if (typeof maximized === 'boolean') {
      this.snapshot.mainMaximized = maximized;
    }
    this.bump();
  }

  setMainWindowState(bounds: WindowBounds | null, maximized: boolean): void {
    this.setMainBounds(bounds, maximized);
  }

  upsertDetachedConversation(record: DetachedConversationWindowState): DetachedConversationWindowState {
    const sessionId = record.sessionId.trim();
    const { windowId } = record;
    const check = this.conversationSessionExists ?? this.sessionExists;
    if (!sessionId || sessionId.length > 128 || (check && !check(sessionId))) {
      throw validationError(t('errors.layoutSessionNotFound'));
    }
    const records = this.snapshot.detachedConversations ??= [];
    if (!isWorkbenchWindowId(windowId) || windowId === 'main' ||
        this.snapshot.detached.some(item => item.windowId === windowId) ||
        records.some(item => item.windowId === windowId && item.sessionId !== sessionId)) {
      throw validationError(t('errors.ipc.windowId'));
    }
    const index = records.findIndex(item => item.sessionId === sessionId);
    if (index < 0 && records.length >= MAX_DETACHED_CONVERSATIONS) {
      throw validationError(t('settings.validationCustomLimit', {
        label: t('workbench.sessionOpenWindow'), max: MAX_DETACHED_CONVERSATIONS,
      }));
    }
    const next = {
      windowId, sessionId, bounds: sanitizeWindowBounds(record.bounds), maximized: record.maximized === true,
    };
    records[index < 0 ? records.length : index] = next;
    this.bump();
    return structuredClone(next);
  }

  setDetachedConversationBounds(windowId: string, bounds: WindowBounds | null, maximized?: boolean): void {
    const record = this.snapshot.detachedConversations?.find(item => item.windowId === windowId);
    if (!record) return;
    record.bounds = sanitizeWindowBounds(bounds);
    if (typeof maximized === 'boolean') record.maximized = maximized;
    this.bump();
  }

  removeDetachedConversation(match: { windowId?: string; sessionId?: string }): boolean {
    const records = this.snapshot.detachedConversations;
    if (!records || (!match.windowId && !match.sessionId)) return false;
    const index = records.findIndex(item =>
      (match.windowId === undefined || item.windowId === match.windowId) &&
      (match.sessionId === undefined || item.sessionId === match.sessionId));
    if (index < 0) return false;
    records.splice(index, 1);
    this.bump();
    return true;
  }

  setDetachedBounds(windowId: string, bounds: WindowBounds | null, maximized?: boolean): void {
    const record = this.snapshot.detached.find((d) => d.windowId === windowId);
    if (!record) return;
    record.bounds = bounds ? sanitizeWindowBounds(bounds) : null;
    if (typeof maximized === 'boolean') {
      record.maximized = maximized;
    }
    this.bump();
  }

  /**
   * 应用一条布局命令。状态在本方法内落定，返回的 effects 交给 WindowRegistry 执行；
   * 调用方（IPC 处理）只负责把新快照回给渲染层。
   */
  apply(command: WorkbenchLayoutCommand): WorkbenchLayoutTransition {
    const effects: WorkbenchLayoutEffect[] = [];
    let changed = false;
    const main = this.snapshot.main;

    switch (command.type) {
      case 'main-patch': {
        const patch = command.patch;
        if (patch.sessionId !== undefined && patch.sessionId !== main.sessionId) {
          const prevSessionId = main.sessionId;
          if (prevSessionId) {
            // S22：切会话前冻结旧浏览器页签的原所属 sessionId，禁止沿主会话漂移劫持已有预览令牌
            for (const tab of main.tabs) {
              if (tab.kind === 'browser' && !tab.sessionId) {
                tab.sessionId = prevSessionId;
              }
            }
          }
          main.sessionId = patch.sessionId;
          // 切会话沿用既有行为：工作台收起（页签保留，下次打开仍在）。
          if (main.open || main.fullscreen) {
            main.open = false;
            main.fullscreen = false;
          }
          changed = true;
        }
        if (typeof patch.open === 'boolean' && patch.open !== main.open) {
          main.open = patch.open;
          if (!patch.open) main.fullscreen = false;
          changed = true;
        }
        if (typeof patch.fullscreen === 'boolean') {
          const next = patch.fullscreen && main.open;
          if (next !== main.fullscreen) {
            main.fullscreen = next;
            changed = true;
          }
        }
        if (typeof patch.split === 'boolean' && patch.split !== main.split) {
          main.split = patch.split;
          if (!main.split) {
            for (const tab of main.tabs) {
              if (tab.pane === 'secondary') tab.pane = 'primary';
            }
            main.activeSecondaryTabId = null;
            const firstPrimary = main.tabs.find((t) => t.pane === 'primary');
            main.activePrimaryTabId = firstPrimary?.id ?? null;
          }
          changed = true;
        }
        if (patch.activePrimaryTabId !== undefined) {
          const next = sanitizeId(patch.activePrimaryTabId);
          const valid =
            next && main.tabs.some((t) => t.id === next && t.pane === 'primary') ? next : null;
          if (valid !== main.activePrimaryTabId) {
            main.activePrimaryTabId = valid;
            changed = true;
          }
        }
        if (patch.activeSecondaryTabId !== undefined) {
          const next = sanitizeId(patch.activeSecondaryTabId);
          const valid =
            next && main.tabs.some((t) => t.id === next && t.pane === 'secondary') ? next : null;
          if (valid !== main.activeSecondaryTabId) {
            main.activeSecondaryTabId = valid;
            changed = true;
          }
        }
        break;
      }

      case 'open-workbench': {
        main.open = true;
        if (main.tabs.length === 0) {
          const id = this.newTabId('menu');
          main.tabs.push(this.createTab(id, {
            kind: 'menu',
            pane: 'primary',
            title: workbenchTabTitle('menu'),
          }));
          main.activePrimaryTabId = id;
        }
        changed = true;
        break;
      }

      case 'add-tab': {
        const result = this.addTab(command.input);
        if (result) {
          if (command.input.open !== false) main.open = true;
          changed = true;
        }
        break;
      }

      case 'close-tab': {
        const tab = main.tabs.find((t) => t.id === command.tabId);
        if (!tab) break;
        if (tab.ptyId) {
          effects.push({ type: 'close-pty', ptyId: tab.ptyId });
        }
        if (tab.detachedWindowId) {
          effects.push({ type: 'close-detached', windowId: tab.detachedWindowId });
        }
        const nextPrimary =
          main.activePrimaryTabId === tab.id
            ? pickNearestDockedTabId(main.tabs, 'primary', tab.id)
            : main.activePrimaryTabId;
        const nextSecondary =
          main.activeSecondaryTabId === tab.id
            ? pickNearestDockedTabId(main.tabs, 'secondary', tab.id)
            : main.activeSecondaryTabId;
        main.tabs = main.tabs.filter((t) => t.id !== tab.id);
        this.snapshot.detached = this.snapshot.detached.filter((d) => d.tabId !== tab.id);
        main.activePrimaryTabId = nextPrimary;
        main.activeSecondaryTabId = nextSecondary;
        if (main.tabs.length === 0) {
          main.open = false;
          main.fullscreen = false;
        }
        changed = true;
        break;
      }

      case 'select-tab': {
        const tab = main.tabs.find((t) => t.id === command.tabId);
        if (!tab || tab.detachedWindowId) break;
        if (command.pane === 'primary' && tab.pane === 'primary') {
          main.activePrimaryTabId = tab.id;
          changed = true;
        } else if (command.pane === 'secondary' && tab.pane === 'secondary') {
          main.activeSecondaryTabId = tab.id;
          changed = true;
        }
        break;
      }

      case 'reorder-tab': {
        const fromIndex = main.tabs.findIndex((t) => t.id === command.tabId);
        if (fromIndex < 0 || !Number.isFinite(command.targetIndex)) break;
        const targetIndex = Math.max(
          0,
          Math.min(main.tabs.length - 1, Math.trunc(command.targetIndex)),
        );
        if (targetIndex === fromIndex) break;
        const [moved] = main.tabs.splice(fromIndex, 1);
        if (!moved) break;
        main.tabs.splice(targetIndex, 0, moved);
        changed = true;
        break;
      }

      case 'set-tab-dirty': {
        const tab = main.tabs.find((t) => t.id === command.tabId);
        if (!tab || tab.dirty === command.dirty) break;
        tab.dirty = command.dirty;
        changed = true;
        break;
      }

      case 'set-tab-pty': {
        const tab = main.tabs.find((t) => t.id === command.tabId);
        if (!tab || tab.ptyId === command.ptyId) break;
        if (tab.ptyId && tab.ptyId !== command.ptyId) {
          effects.push({ type: 'close-pty', ptyId: tab.ptyId });
        }
        tab.ptyId = command.ptyId;
        changed = true;
        break;
      }

      case 'set-tab-file': {
        const tab = main.tabs.find((t) => t.id === command.tabId);
        if (!tab) break;
        const nextFilePath = sanitizePath(command.filePath);
        const nextTitle =
          command.title === undefined
            ? tab.title
            : clampTitle(command.title, workbenchTabTitle(tab.kind));
        if (tab.selectedFilePath === nextFilePath && tab.title === nextTitle) break;
        tab.selectedFilePath = nextFilePath;
        tab.title = nextTitle;
        changed = true;
        break;
      }

      case 'detach': {
        const tab = main.tabs.find((t) => t.id === command.tabId);
        if (!tab) {
          throw validationError(t('errors.layoutTabMissing'));
        }
        if (tab.detachedWindowId) {
          throw validationError(t('errors.layoutTabAlreadyDetached'));
        }
        if (tab.kind === 'menu') {
          throw validationError(t('errors.layoutMenuCannotDetach'));
        }
        if (tab.kind === 'browser') {
          throw validationError(t('workbench.detachUnsupported'));
        }
        if (tab.dirty) {
          throw validationError(t('errors.layoutUnsavedEditor'));
        }
        if (!command.sessionId.trim()) {
          throw validationError(t('errors.layoutSessionMissing'));
        }
        // 会话必须真实存在：否则独立窗口读不到工作区，只能变成一个关不掉的空壳。
        if (this.sessionExists && !this.sessionExists(command.sessionId)) {
          throw validationError(t('errors.layoutSessionNotFound'));
        }
        const windowId = this.newWindowId();
        const record: DetachedWindowState = {
          windowId,
          tabId: tab.id,
          sessionId: command.sessionId,
          bounds: sanitizeWindowBounds(command.bounds),
          maximized: false,
        };
        const nextPrimary =
          tab.pane === 'primary' && main.activePrimaryTabId === tab.id
            ? pickNearestDockedTabId(main.tabs, 'primary', tab.id)
            : main.activePrimaryTabId;
        const nextSecondary =
          tab.pane === 'secondary' && main.activeSecondaryTabId === tab.id
            ? pickNearestDockedTabId(main.tabs, 'secondary', tab.id)
            : main.activeSecondaryTabId;
        tab.detachedWindowId = windowId;
        main.activePrimaryTabId = nextPrimary;
        main.activeSecondaryTabId = nextSecondary;
        this.snapshot.detached.push(record);
        effects.push({ type: 'create-detached', record: { ...record } });
        changed = true;
        break;
      }

      case 'reattach': {
        const record = this.snapshot.detached.find((d) => d.windowId === command.windowId);
        if (!record) break;
        const tab = main.tabs.find((t) => t.id === record.tabId);
        if (tab) {
          tab.detachedWindowId = null;
          if (tab.pane === 'primary') {
            main.activePrimaryTabId = tab.id;
          } else {
            main.activeSecondaryTabId = tab.id;
          }
        }
        this.snapshot.detached = this.snapshot.detached.filter(
          (d) => d.windowId !== command.windowId,
        );
        effects.push({ type: 'close-detached', windowId: command.windowId });
        changed = true;
        break;
      }

      case 'focus-window': {
        // 只聚焦已存在的拖出窗口，不改布局状态。
        if (this.snapshot.detached.some((d) => d.windowId === command.windowId)) {
          effects.push({ type: 'focus-window', windowId: command.windowId });
        }
        break;
      }

      case 'focus-main': {
        effects.push({ type: 'focus-main' });
        break;
      }

      case 'detach-conversation':
        break;

      default: {
        const exhaustive: never = command;
        throw validationError(t('errors.layoutUnknownCommand', { command: JSON.stringify(exhaustive) }));
      }
    }

    if (changed) this.bump();
    return { snapshot: this.getSnapshot(), effects, changed };
  }

  /** 立即落盘（退出前调用；常规变更由 scheduleSave 去抖）。 */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.filePath) return;
    const sanitizedMain: WorkbenchMainLayout = {
      ...this.snapshot.main,
      tabs: this.snapshot.main.tabs.map((tab) => {
        if (!isEphemeralLocalPreviewUrl(tab.initialUrl)) return tab;
        const { initialUrl: _dropUrl, initialUrlNonce: _dropNonce, ...rest } = tab;
        return rest;
      }),
    };
    const payload = JSON.stringify(
      {
        version: LAYOUT_FILE_VERSION,
        savedAt: new Date().toISOString(),
        layout: {
          revision: this.snapshot.revision,
          mainBounds: this.snapshot.mainBounds,
          mainMaximized: this.snapshot.mainMaximized === true,
          main: sanitizedMain,
          detached: this.snapshot.detached,
          detachedConversations: this.snapshot.detachedConversations ?? [],
        },
      },
      null,
      2,
    );
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.filePath);
    } catch (err) {
      this.onError(err);
    }
  }

  scheduleSave(delayMs = 250): void {
    if (!this.filePath) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, delayMs);
    this.saveTimer.unref?.();
  }

  dispose(): void {
    this.flush();
  }

  private bump(): void {
    this.revision += 1;
    this.snapshot.revision = this.revision;
    this.scheduleSave();
  }

  private createTab(id: string, input: {
    kind: WorkbenchTabState['kind'];
    pane: WorkbenchPane;
    title: string;
    selectedFilePath?: string | null;
    selectedChangeId?: string | null;
    selectedTurnId?: string | null;
    selectedSubagentRunId?: string | null;
    selectedSubagentSessionId?: string | null;
    selectedExternalCliTaskId?: string | null;
    selectedPluginId?: string | null;
    selectedSlotId?: string | null;
    sessionId?: string | null;
    initialUrl?: string | null;
    initialUrlNonce?: number;
  }): WorkbenchTabState {
    const initialUrl = sanitizeInitialUrl(input.initialUrl);
    const initialUrlNonce =
      typeof input.initialUrlNonce === 'number' &&
      Number.isFinite(input.initialUrlNonce) &&
      input.initialUrlNonce >= 0
        ? Math.trunc(input.initialUrlNonce)
        : initialUrl
          ? 1
          : undefined;
    return {
      id,
      kind: input.kind,
      title: clampTitle(input.title, workbenchTabTitle(input.kind)),
      pane: input.pane,
      selectedFilePath: sanitizePath(input.selectedFilePath),
      ...(input.selectedChangeId !== undefined ? { selectedChangeId: sanitizeId(input.selectedChangeId) } : {}),
      selectedTurnId: sanitizeId(input.selectedTurnId),
      selectedSubagentRunId: sanitizeId(input.selectedSubagentRunId),
      selectedSubagentSessionId: input.selectedSubagentSessionId?.trim()
        ? input.selectedSubagentSessionId.trim().slice(0, 128)
        : null,
      selectedExternalCliTaskId: input.selectedExternalCliTaskId?.trim()
        ? input.selectedExternalCliTaskId.trim().slice(0, 128)
        : null,
      selectedPluginId: input.selectedPluginId?.trim()
        ? input.selectedPluginId.trim().slice(0, 128)
        : null,
      selectedSlotId: input.selectedSlotId?.trim()
        ? input.selectedSlotId.trim().slice(0, 128)
        : null,
      sessionId: input.sessionId?.trim() ? input.sessionId.trim().slice(0, 128) : null,
      ptyId: null,
      dirty: false,
      detachedWindowId: null,
      ...(initialUrl !== null ? { initialUrl } : {}),
      ...(initialUrlNonce !== undefined ? { initialUrlNonce } : {}),
    };
  }

  private addTab(input: WorkbenchAddTabInput): WorkbenchTabState | null {
    const main = this.snapshot.main;
    if (!isWorkbenchTabKind(input.kind)) {
      throw validationError(t('errors.layoutUnknownTabKind'));
    }
    if (!isWorkbenchPane(input.pane)) {
      throw validationError(t('errors.layoutInvalidPane'));
    }
    const filePath = sanitizePath(input.selectedFilePath);
    // 页签归属会话：null = 跟随主会话。侧边对话的页签带自己的会话 id，复用时必须按它区分，
    // 否则侧边改动会复用主会话的页签、显示成主会话的内容。
    const ownerSessionId = input.sessionId?.trim() ? input.sessionId.trim() : null;

    // 「更改」/「子代理会话」这类页签按类型 + 归属会话复用：同一时间各保留一个。
    if (input.reuse === 'kind') {
      const existing = main.tabs.find(
        (t) =>
          t.kind === input.kind && t.pane === input.pane && t.sessionId === ownerSessionId,
      );
      if (existing) {
        existing.selectedFilePath = filePath ?? existing.selectedFilePath;
        if (input.selectedChangeId !== undefined) existing.selectedChangeId = sanitizeId(input.selectedChangeId);
        if (input.selectedTurnId !== undefined) {
          existing.selectedTurnId = sanitizeId(input.selectedTurnId);
        }
        if (input.selectedSubagentRunId !== undefined) {
          existing.selectedSubagentRunId = sanitizeId(input.selectedSubagentRunId);
        }
        if (input.selectedSubagentSessionId !== undefined) {
          existing.selectedSubagentSessionId = input.selectedSubagentSessionId?.trim()
            ? input.selectedSubagentSessionId.trim().slice(0, 128)
            : null;
        }
        if (input.selectedExternalCliTaskId !== undefined) {
          existing.selectedExternalCliTaskId = input.selectedExternalCliTaskId?.trim()
            ? input.selectedExternalCliTaskId.trim().slice(0, 128)
            : null;
        }
        if (input.selectedPluginId !== undefined) {
          existing.selectedPluginId = input.selectedPluginId?.trim()
            ? input.selectedPluginId.trim().slice(0, 128)
            : null;
        }
        if (input.selectedSlotId !== undefined) {
          existing.selectedSlotId = input.selectedSlotId?.trim()
            ? input.selectedSlotId.trim().slice(0, 128)
            : null;
        }
        if ((input.kind === 'subagent-session' || input.kind === 'editor' || input.kind === 'plugin') && input.title.trim()) {
          existing.title = clampTitle(input.title, existing.title);
        }
        if (input.kind === 'browser' && input.initialUrl) {
          const nextUrl = sanitizeInitialUrl(input.initialUrl);
          if (nextUrl) {
            existing.initialUrl = nextUrl;
            existing.initialUrlNonce = (existing.initialUrlNonce ?? 0) + 1;
            if (input.title.trim()) {
              existing.title = clampTitle(input.title, existing.title);
            }
          }
        }
        if (input.pane === 'primary') main.activePrimaryTabId = existing.id;
        else main.activeSecondaryTabId = existing.id;
        return existing;
      }
    }
    // 编辑器按同分栏 + 同路径 + 同归属会话复用，避免同一文件开出多个页签。
    if (input.reuse === 'path' && input.kind === 'editor' && filePath) {
      const existing = main.tabs.find(
        (t) =>
          t.kind === 'editor' &&
          t.pane === input.pane &&
          t.selectedFilePath === filePath &&
          t.sessionId === ownerSessionId,
      );
      if (existing) {
        if (input.pane === 'primary') main.activePrimaryTabId = existing.id;
        else main.activeSecondaryTabId = existing.id;
        return existing;
      }
    }

    const replaceTabId = input.replaceTabId ?? null;
    if (replaceTabId) {
      const target = main.tabs.find((t) => t.id === replaceTabId);
      if (target) {
        const replacement = this.createTab(target.id, {
          kind: input.kind,
          pane: target.pane,
          title: input.title,
          selectedFilePath: filePath,
          selectedTurnId: input.selectedTurnId,
          selectedSubagentRunId: input.selectedSubagentRunId,
          selectedSubagentSessionId: input.selectedSubagentSessionId,
          selectedExternalCliTaskId: input.selectedExternalCliTaskId,
          selectedPluginId: input.selectedPluginId,
          selectedSlotId: input.selectedSlotId,
          sessionId: ownerSessionId,
          initialUrl: input.initialUrl,
        });
        replacement.detachedWindowId = target.detachedWindowId;
        main.tabs = main.tabs.map((t) => (t.id === target.id ? replacement : t));
        if (!replacement.detachedWindowId) {
          if (replacement.pane === 'primary') main.activePrimaryTabId = replacement.id;
          else main.activeSecondaryTabId = replacement.id;
        }
        return replacement;
      }
    }

    if (main.tabs.length >= MAX_WORKBENCH_TABS) {
      throw validationError(t('errors.layoutTabLimit', { limit: MAX_WORKBENCH_TABS }));
    }

    const tab = this.createTab(this.newTabId(input.kind), {
      kind: input.kind,
      pane: input.pane,
      title: input.title,
      selectedFilePath: filePath,
      selectedChangeId: input.selectedChangeId,
      selectedTurnId: input.selectedTurnId,
      selectedSubagentRunId: input.selectedSubagentRunId,
      selectedSubagentSessionId: input.selectedSubagentSessionId,
      selectedExternalCliTaskId: input.selectedExternalCliTaskId,
      selectedPluginId: input.selectedPluginId,
      selectedSlotId: input.selectedSlotId,
      sessionId: ownerSessionId,
      initialUrl: input.initialUrl,
    });
    main.tabs.push(tab);
    if (tab.pane === 'primary') main.activePrimaryTabId = tab.id;
    else main.activeSecondaryTabId = tab.id;
    return tab;
  }
}
