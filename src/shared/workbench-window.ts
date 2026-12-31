import { t, translate } from './i18n/index.js';

/**
 * 工作台多窗布局契约（主进程唯一状态源）。
 *
 * 为什么放在 shared：主进程持有布局与页签，渲染层（主窗与每个拖出窗口）只读写同一份快照。
 * 两侧共用这里的类型与常量，避免「渲染层各存一份、字段名漂移」。
 */

export const WORKBENCH_STARTER_TAB_KINDS = [
  'explorer', 'changes', 'review', 'terminal', 'browser', 'side-chat', 'team', 'external-cli',
] as const;
export type WorkbenchStarterTabKind = (typeof WORKBENCH_STARTER_TAB_KINDS)[number];
export const DEFAULT_WORKBENCH_PINNED_CARDS: readonly WorkbenchStarterTabKind[] = [
  'explorer', 'changes', 'terminal', 'browser',
];

export function normalizeWorkbenchPinnedCards(value: unknown): WorkbenchStarterTabKind[] {
  if (!Array.isArray(value)) return [...DEFAULT_WORKBENCH_PINNED_CARDS];
  const valid = value.filter((kind): kind is WorkbenchStarterTabKind =>
    WORKBENCH_STARTER_TAB_KINDS.includes(kind),
  );
  return [...new Set(valid)];
}

export const WORKBENCH_TAB_KINDS = [
  'menu',
  'explorer',
  'changes',
  /** 独立代码审查：绑定主会话，仅主窗口承载。 */
  'review',
  'terminal',
  'editor',
  'browser',
  /** 侧边对话：独立 session，承载在工作台页签里（不是浮层）。 */
  'side-chat',
  /** 团队看板：挂在本会话的团队上，页签身份是会话（M4 切片 7）。 */
  'team',
  /** 单人子代理会话视图（G4：在工作台直接对照查看单个 1/2 级子代理对话，不开团队重看板）。 */
  'subagent-session',
  /** 外部官方 CLI 协同侧边面板（Wave 4 P4-B）。 */
  'external-cli',
  /** 声明式插件工作台页签（M6-6B）。 */
  'plugin',
] as const;

export interface WorkbenchStartDragInput {
  sessionId: string;
  path: string;
}

export type WorkbenchTabKind = (typeof WORKBENCH_TAB_KINDS)[number];

/**
 * 页签标题的**唯一真源**（2026-11-19 归并）。
 *
 * 为什么放 shared：主进程的布局收敛（缺标题时兜底）与渲染层的页签元数据都要用它。
 * 此前散落四处（tab-meta / DetachedTabControls / workbench-layout-store / App.titleMap），
 * 改一处就漂移——主进程那份还漏了 browser 与 side-chat。
 */
export const WORKBENCH_TAB_TITLES: Record<WorkbenchTabKind, string> = {
  menu: translate('zh-CN', 'common.workbenchTab.menu'),
  explorer: translate('zh-CN', 'common.workbenchTab.explorer'),
  changes: translate('zh-CN', 'common.workbenchTab.changes'),
  review: translate('zh-CN', 'common.workbenchTab.review'),
  terminal: translate('zh-CN', 'common.workbenchTab.terminal'),
  editor: translate('zh-CN', 'common.workbenchTab.editor'),
  browser: translate('zh-CN', 'common.workbenchTab.browser'),
  'side-chat': translate('zh-CN', 'common.workbenchTab.side-chat'),
  team: translate('zh-CN', 'common.workbenchTab.team'),
  'subagent-session': translate('zh-CN', 'common.workbenchTab.subagent-session'),
  'external-cli': translate('zh-CN', 'common.workbenchTab.external-cli'),
  plugin: translate('zh-CN', 'common.workbenchTab.plugin'),
};

/** 按种类取标题，未知种类兜底「工作台」（不抛错，布局收敛要容错）。 */
export function workbenchTabTitle(kind: WorkbenchTabKind): string {
  return WORKBENCH_TAB_TITLES[kind] ?? translate('zh-CN', 'common.workbenchTab.fallback');
}

/** 页签展示按 kind 译显，布局默认标题由 workbenchTabTitle 提供。 */
export function workbenchTabDisplayTitle(kind: WorkbenchTabKind): string {
  return t(`common.workbenchTab.${kind}`);
}

export type WorkbenchPane = 'primary' | 'secondary';

/** 页签描述：布局里的稳定身份，拖出/回嵌只换宿主窗口，不改页签身份。 */
export interface WorkbenchTabState {
  id: string;
  kind: WorkbenchTabKind;
  title: string;
  pane: WorkbenchPane;
  selectedFilePath: string | null;
  selectedChangeId?: string | null;
  selectedTurnId: string | null;
  selectedSubagentRunId?: string | null;
  selectedSubagentSessionId?: string | null;
  selectedExternalCliTaskId?: string | null;
  selectedPluginId?: string | null;
  selectedSlotId?: string | null;
  /**
   * 页签所属会话：null = 跟随主会话；侧边对话打开的文件与更改页签归它自己的会话，
   * 读取守卫与保存记录都按这个会话走。
   */
  sessionId: string | null;
  /**
   * 终端页签当前归属的 PTY。PTY 归主进程，拖出/回嵌只转移订阅者；
   * 应用重启后 shell 不存在，启动时会清空该字段并新建终端。
   */
  ptyId: string | null;
  /** 编辑器是否有未保存缓冲（缓冲只在渲染层，这里只存标记用于拦截拖出）。 */
  dirty: boolean;
  /** 已拖出到的窗口 id；null 表示页签在主窗。 */
  detachedWindowId: string | null;
  /** 内置浏览器页签目标 URL（仅允许 http/https，不持久化临时 127.0.0.1 预览地址）。 */
  initialUrl?: string | null;
  /** 每次复用 browser 页签重新定位 HTML/URL 时递增，驱动已有页签导航。 */
  initialUrlNonce?: number;
}

export interface WorkbenchFileRename {
  fromPath: string;
  toPath: string;
  isDirectory: boolean;
  windows: boolean;
  /** 改名前已有独立编辑页签的目标路径。 */
  occupiedTargetPaths?: readonly string[];
}

export function workbenchRenamePathKey(filePath: string, rename: WorkbenchFileRename): string {
  return rename.windows ? filePath.replaceAll('\\', '/').toLowerCase() : filePath;
}

/** 只匹配完整路径，目录改名时也匹配其后代。返回路径保留文件名原有拼写。 */
export function remapWorkbenchFilePath(filePath: string, rename: WorkbenchFileRename): string | null {
  const normalize = (value: string) => workbenchRenamePathKey(value, rename);
  const { fromPath, toPath, isDirectory } = rename;
  if (normalize(filePath) === normalize(fromPath)) return toPath;
  const suffix = filePath.slice(fromPath.length);
  if (!isDirectory || !normalize(suffix).startsWith('/') || normalize(filePath.slice(0, fromPath.length)) !== normalize(fromPath)) {
    return null;
  }
  return toPath + suffix;
}

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WorkbenchMainLayout {
  /** 主窗当前会话：页签属于会话，切会话时工作台收起但页签保留。 */
  sessionId: string | null;
  open: boolean;
  fullscreen: boolean;
  split: boolean;
  activePrimaryTabId: string | null;
  activeSecondaryTabId: string | null;
  tabs: WorkbenchTabState[];
}

/** 一个拖出的窗口：窗口 id ↔ 页签 + 会话 + 上次的屏幕位置。 */
export interface DetachedWindowState {
  windowId: string;
  tabId: string;
  sessionId: string;
  bounds: WindowBounds | null;
  maximized?: boolean;
}

export interface DetachedConversationWindowState {
  windowId: string;
  sessionId: string;
  bounds: WindowBounds | null;
  maximized?: boolean;
}

export const MAX_DETACHED_CONVERSATIONS = 16;

export interface WorkbenchLayoutSnapshot {
  /** 单调递增的版本号：渲染层据此丢弃乱序到达的旧快照。 */
  revision: number;
  /** 主窗 bounds；null = 用默认尺寸（首次启动或记录失效）。 */
  mainBounds: WindowBounds | null;
  /** 主窗是否处于最大化状态。 */
  mainMaximized?: boolean;
  main: WorkbenchMainLayout;
  detached: DetachedWindowState[];
  detachedConversations?: DetachedConversationWindowState[];
  conversationWindows?: Readonly<Record<string, string>>;
  /** 主窗当前实际会话；独立窗据此识别同目录的另一个会话。 */
  mainSessionId?: string | null;
}

export interface WorkbenchWindowInfo {
  /** 调用方窗口 id：主窗为 'main'，拖出窗口为窗口记录 id。 */
  windowId: string;
  role: 'main' | 'detached';
  /** 拖出窗口承载的页签；主窗为 null。 */
  tabId: string | null;
  sessionId: string | null;
}

export interface WorkbenchMainPatch {
  sessionId?: string | null;
  open?: boolean;
  fullscreen?: boolean;
  split?: boolean;
  activePrimaryTabId?: string | null;
  activeSecondaryTabId?: string | null;
}

export interface WorkbenchAddTabInput {
  kind: WorkbenchTabKind;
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
  /** 页签归属会话；缺省/空 = 跟随主会话（侧边对话的页签带自己的会话 id）。 */
  sessionId?: string | null;
  /** 「新标签页」菜单点选后就地替换该页签，不追加。 */
  replaceTabId?: string | null;
  /**
   * 复用已有页签：'path' 按同分栏同路径复用编辑器页签；'kind' 按类型复用（如「更改」）。
   * 复用时只更新选中文件并激活，不新建页签。
   */
  reuse?: 'path' | 'kind' | null;
  /** 是否顺带展开工作台；默认 true（点开文件/差异要让用户看得见结果）。 */
  open?: boolean;
  /** 内置浏览器页签初始或导航目标地址（http/https）。 */
  initialUrl?: string | null;
}

export type WorkbenchLayoutCommand =
  | { type: 'main-patch'; patch: WorkbenchMainPatch }
  | { type: 'add-tab'; input: WorkbenchAddTabInput }
  | { type: 'close-tab'; tabId: string }
  | { type: 'select-tab'; tabId: string; pane: WorkbenchPane }
  | { type: 'reorder-tab'; tabId: string; targetIndex: number }
  | { type: 'set-tab-dirty'; tabId: string; dirty: boolean }
  | { type: 'set-tab-pty'; tabId: string; ptyId: string | null }
  | { type: 'set-tab-file'; tabId: string; filePath: string | null; title?: string | null }
  | { type: 'open-workbench' }
  | { type: 'detach'; tabId: string; sessionId: string; bounds: WindowBounds | null }
  | { type: 'detach-conversation'; sessionId: string; bounds: WindowBounds | null }
  | { type: 'reattach'; windowId: string; closeOnly?: true }
  | { type: 'focus-window'; windowId: string }
  | { type: 'focus-main' };

/** 布局命令实际造成会话换窗时，需要撤销凭证请求的作用域；主窗发起但独立窗尚未确认的收回不算。 */
export function vaultLayoutScopeForCommand(
  command: WorkbenchLayoutCommand,
  source: Pick<WorkbenchWindowInfo, 'windowId' | 'role'>,
  alreadyDetached: boolean,
): { target: 'session' | 'window'; id: string } | null {
  if (command.type === 'detach-conversation') {
    return alreadyDetached ? null : { target: 'session', id: command.sessionId };
  }
  if (command.type === 'reattach' && source.role === 'detached' && source.windowId === command.windowId) {
    return { target: 'window', id: command.windowId };
  }
  return null;
}

export const MAIN_WINDOW_ID = 'main';

export const MAX_WORKBENCH_TABS = 40;
export const MAX_TAB_TITLE_LENGTH = 160;
export const MAX_TAB_PATH_LENGTH = 4096;

/** 页签 id 只接受渲染层生成的安全字符集，避免把任意字符串当键或路径片段使用。 */
const TAB_ID_PATTERN = /^[A-Za-z0-9_-]{1,96}$/;

export function isWorkbenchTabKind(value: unknown): value is WorkbenchTabKind {
  return (
    typeof value === 'string' &&
    (WORKBENCH_TAB_KINDS as readonly string[]).includes(value)
  );
}

export function isWorkbenchTabId(value: unknown): value is string {
  return typeof value === 'string' && TAB_ID_PATTERN.test(value);
}

export function isWorkbenchPane(value: unknown): value is WorkbenchPane {
  return value === 'primary' || value === 'secondary';
}

/** 窗口 id：主窗固定 'main'，拖出窗口用 'win_<uuid-ish>'。 */
const WINDOW_ID_PATTERN = /^(main|win_[A-Za-z0-9_-]{4,64})$/;

export function isWorkbenchWindowId(value: unknown): value is string {
  return typeof value === 'string' && WINDOW_ID_PATTERN.test(value);
}

/**
 * 屏幕坐标落在多显示器上可以为负，但不能无限大；尺寸给下限，避免还原出不可用的小窗。
 * 这里只做结构收敛，实际可见性由主进程按显示器工作区裁剪。
 */
export function sanitizeWindowBounds(raw: unknown): WindowBounds | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const nums = ['x', 'y', 'width', 'height'] as const;
  for (const key of nums) {
    if (typeof rec[key] !== 'number' || !Number.isFinite(rec[key] as number)) {
      return null;
    }
  }
  const x = Math.round(rec.x as number);
  const y = Math.round(rec.y as number);
  const width = Math.round(rec.width as number);
  const height = Math.round(rec.height as number);
  if (Math.abs(x) > 20000 || Math.abs(y) > 20000) {
    return null;
  }
  return {
    x,
    y,
    width: Math.min(12000, Math.max(320, width)),
    height: Math.min(12000, Math.max(240, height)),
  };
}

export function createEmptyWorkbenchLayout(): WorkbenchLayoutSnapshot {
  return {
    revision: 0,
    mainBounds: null,
    mainMaximized: false,
    main: {
      sessionId: null,
      open: false,
      fullscreen: false,
      split: false,
      activePrimaryTabId: null,
      activeSecondaryTabId: null,
      tabs: [],
    },
    detached: [],
    detachedConversations: [],
  };
}
