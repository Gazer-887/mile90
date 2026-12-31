import path from 'node:path';
import type { JsonObject, JsonValue, ScratchpadColor, ScratchpadNote, SessionGoal } from '../../shared/contracts.js';
import { DEFAULT_SCRATCHPAD_COLOR, SCRATCHPAD_COLORS } from '../../shared/contracts.js';
import type { HarnessUiActionEvent } from '../../shared/desktop.js';
import { SETTINGS_SECTIONS, type SettingsSectionId } from '../../shared/settings-sections.js';
import { CoreError, notFound, validationError } from '../errors.js';
import { evaluatePath } from '../security/index.js';
import { DEFAULT_GOAL_MAX_ROUNDS } from '../session/goal-controller.js';
import type { ToolExecutionContext, ToolRuntimeOptions } from './file-tools.js';

export type { HarnessUiActionEvent };

export const WORKBENCH_SHOW_TABS = [
  'browser',
  'editor',
  'diff',
  'team',
  'terminal',
  'review',
  'explorer',
] as const;

export type WorkbenchShowTab = (typeof WORKBENCH_SHOW_TABS)[number];

const WORKBENCH_SHOW_TAB_SET = new Set<string>(WORKBENCH_SHOW_TABS);
const SETTINGS_SECTION_SET = new Set<string>(SETTINGS_SECTIONS.map((s) => s.id));
const SCRATCHPAD_COLOR_SET = new Set<string>(SCRATCHPAD_COLORS);
const MAX_GOAL_OBJECTIVE_CHARS = 500;
const MAX_SCRATCHPAD_CONTENT_CHARS = 20_000;

export interface WorkbenchInspectState {
  visible: boolean;
  activeTab: string | null;
  openFiles: string[];
  browser: {
    tabCount: number;
    activePageId: string | null;
    activeUrl: string | null;
    hidden: boolean;
  };
}

export interface HarnessActionPort {
  isDesktopAvailable(): boolean;
  getWorkbenchSnapshot?(sessionId?: string | null): WorkbenchInspectState | null;
  openTab(input: {
    sessionId: string;
    tab: WorkbenchShowTab;
  }): Promise<{ workbenchVisible: boolean; activeTab: string }>;
  openFile(input: {
    sessionId: string;
    canonicalPath: string;
    line?: number;
  }): Promise<{ workbenchVisible: boolean; path: string; line?: number }>;
  previewHtml(input: {
    sessionId: string;
    canonicalPath: string;
    rootDir: string;
    mode: 'static' | 'interactive';
  }): Promise<{ workbenchVisible: boolean; url: string; title: string; mode: 'static' | 'interactive' }>;
  openSettings(input: {
    section: SettingsSectionId;
  }): Promise<{ opened: true; section: SettingsSectionId }>;
  revealBrowser(input: {
    sessionId: string;
    pageId?: string;
  }): Promise<{ workbenchVisible: boolean }>;
  notifyUiAction?(event: HarnessUiActionEvent): void;
}

function asPlainObject(raw: unknown, toolName: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw validationError(`${toolName} 参数必须为对象`);
  }
  return raw as Record<string, unknown>;
}

function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function deriveNoteTitle(content: string): string {
  const firstLine = content.replace(/\r\n/g, '\n').split('\n').find((line) => line.trim().length > 0)?.trim() ?? '';
  return firstLine.slice(0, 60) || '便签';
}

function assertAuthorizedWorkspaceFile(
  runtime: ToolRuntimeOptions,
  sessionId: string,
  rawPath: string,
  purpose: string,
): { canonicalPath: string; workspaceRootReal: string; rootDir: string } {
  const session = runtime.service.storage.getSession(sessionId);
  if (!session || session.deletedAt) {
    throw notFound('Session', sessionId);
  }
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw validationError(`${purpose}路径不能为空或包含非法字符`);
  }
  if (/^file:\/\//i.test(trimmed)) {
    throw validationError(`${purpose}请传工作区内相对路径或绝对路径，不要使用 file:// 协议`);
  }
  const policy = runtime.gate.getPathPolicy();
  const ev = evaluatePath(trimmed, session.workspaceRoot, policy);
  if (!ev.ok || !ev.canonicalRealPath || !ev.workspaceRootReal) {
    throw validationError(`拒绝访问越界或非法${purpose}路径（${ev.reason ?? 'invalid_path'}）`);
  }
  runtime.gate.assertNotDeadZone(ev);
  if (
    ev.isProtectedPath ||
    ev.isVaultPath ||
    ev.isHardHostBoundary ||
    ev.pathTier === 'L0' ||
    ev.pathTier === 'L1' ||
    ev.isCrossWorkspace ||
    !isPathInsideRoot(ev.canonicalRealPath, ev.workspaceRootReal)
  ) {
    throw new CoreError('APPROVAL_DENIED', `安全策略禁止${purpose}受保护或工作区外路径`, {
      recoverable: true,
      detail: ev.protectedReason ?? ev.reason ?? 'path_outside_workspace',
    });
  }
  if (!ev.exists || !ev.targetStat?.isFile) {
    throw notFound('File', trimmed);
  }
  const rootDir = isPathInsideRoot(ev.canonicalRealPath, ev.workspaceRootReal)
    ? ev.workspaceRootReal
    : path.dirname(ev.canonicalRealPath);
  return {
    canonicalPath: ev.canonicalRealPath,
    workspaceRootReal: ev.workspaceRootReal,
    rootDir,
  };
}

export async function runWorkbenchShowTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
  port: HarnessActionPort | null,
): Promise<JsonObject> {
  const obj = asPlainObject(rawArgs, 'workbench_show');
  const action = obj.action;
  if (
    action !== 'open_tab' &&
    action !== 'open_file' &&
    action !== 'preview_html' &&
    action !== 'open_settings'
  ) {
    throw validationError('workbench_show 参数 action 只能是 open_tab / open_file / preview_html / open_settings');
  }

  // 所有入参、白名单和路径安全守卫先于桌面可用性校验执行，确保无头环境下同样拒绝越界/非法参数。
  if (action === 'open_tab') {
    const tab = typeof obj.tab === 'string' ? obj.tab.trim() : '';
    if (!WORKBENCH_SHOW_TAB_SET.has(tab)) {
      throw validationError(`workbench_show(open_tab) 的 tab 只能是 ${WORKBENCH_SHOW_TABS.join(' / ')}`);
    }
    if (!port || !port.isDesktopAvailable()) {
      return {
        ok: false,
        reason: 'desktop_only',
        message: '当前为无头或命令行环境，工作台界面仅桌面端可用。',
      };
    }
    const res = await port.openTab({ sessionId: context.sessionId, tab: tab as WorkbenchShowTab });
    return { ok: true, action, tab, workbenchVisible: res.workbenchVisible, activeTab: res.activeTab };
  }

  if (action === 'open_file') {
    const rawPath = typeof obj.path === 'string' ? obj.path : '';
    let line: number | undefined;
    if (obj.line !== undefined) {
      if (typeof obj.line !== 'number' || !Number.isInteger(obj.line) || obj.line <= 0) {
        throw validationError('workbench_show(open_file) 参数 line 必须为正整数');
      }
      line = obj.line;
    }
    const target = assertAuthorizedWorkspaceFile(runtime, context.sessionId, rawPath, '打开文件');
    if (!port || !port.isDesktopAvailable()) {
      return {
        ok: false,
        reason: 'desktop_only',
        message: '当前为无头或命令行环境，工作台编辑器仅桌面端可用。',
      };
    }
    const res = await port.openFile({
      sessionId: context.sessionId,
      canonicalPath: target.canonicalPath,
      ...(line !== undefined ? { line } : {}),
    });
    return {
      ok: true,
      action,
      path: res.path,
      ...(res.line !== undefined ? { line: res.line } : {}),
      workbenchVisible: res.workbenchVisible,
    };
  }

  if (action === 'preview_html') {
    const rawPath = typeof obj.path === 'string' ? obj.path : '';
    const mode = obj.mode === undefined ? 'interactive' : obj.mode;
    if (mode !== 'static' && mode !== 'interactive') {
      throw validationError('workbench_show(preview_html) 参数 mode 只能是 static 或 interactive');
    }
    const target = assertAuthorizedWorkspaceFile(runtime, context.sessionId, rawPath, '预览 HTML');
    const ext = path.extname(target.canonicalPath).toLowerCase();
    if (ext !== '.html' && ext !== '.htm') {
      throw validationError('workbench_show(preview_html) 仅支持 .html 或 .htm 文件');
    }
    if (!port || !port.isDesktopAvailable()) {
      return {
        ok: false,
        reason: 'desktop_only',
        message: '当前为无头或命令行环境，内置浏览器预览仅桌面端可用。',
      };
    }
    const res = await port.previewHtml({
      sessionId: context.sessionId,
      canonicalPath: target.canonicalPath,
      rootDir: target.rootDir,
      mode,
    });
    return {
      ok: true,
      action,
      path: target.canonicalPath,
      url: res.url,
      title: res.title,
      mode: res.mode,
      workbenchVisible: res.workbenchVisible,
    };
  }

  const section = typeof obj.section === 'string' ? obj.section.trim() : '';
  if (!SETTINGS_SECTION_SET.has(section)) {
    throw validationError(
      `workbench_show(open_settings) 参数 section 不在允许白名单内（允许：${SETTINGS_SECTIONS.map((s) => s.id).join(', ')}）`,
    );
  }
  if (!port || !port.isDesktopAvailable()) {
    return {
      ok: false,
      reason: 'desktop_only',
      message: '当前为无头或命令行环境，设置页面仅桌面端可用。',
    };
  }
  const res = await port.openSettings({ section: section as SettingsSectionId });
  return { ok: true, action, section: res.section, opened: res.opened };
}

export interface GoalManageOptions {
  isSubagent: boolean;
  isTeamMember: boolean;
  defaultMaxRounds?: () => number;
  port: HarnessActionPort | null;
}

function serializeGoal(goal: SessionGoal | null): JsonValue {
  if (!goal) return null;
  return {
    objective: goal.objective,
    status: goal.status,
    continuation: goal.continuation === true,
    rounds: goal.rounds ?? 0,
    maxRounds: goal.maxRounds ?? DEFAULT_GOAL_MAX_ROUNDS,
    blockedReason: goal.blockedReason ?? null,
  };
}

export async function runGoalManageTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
  options: GoalManageOptions,
): Promise<JsonObject> {
  const obj = asPlainObject(rawArgs, 'goal_manage');
  const action = obj.action;
  if (
    action !== 'get' &&
    action !== 'set' &&
    action !== 'pause' &&
    action !== 'resume' &&
    action !== 'clear'
  ) {
    throw validationError('goal_manage 参数 action 只能是 get / set / pause / resume / clear');
  }

  const storage = runtime.service.storage;
  const session = storage.getSession(context.sessionId);
  if (!session || session.deletedAt) {
    throw notFound('Session', context.sessionId);
  }

  const existing = typeof storage.getSessionGoal === 'function' ? storage.getSessionGoal(session.id) : null;
  if (action === 'get') {
    return {
      ok: true,
      action,
      goal: serializeGoal(existing),
    };
  }

  // 🔴 硬锁写边界：只有主会话本身允许创建/暂停/恢复/清除 Goal；子代理、团队成员与支线对话一律禁止。
  if (session.kind !== 'main' || options.isSubagent || options.isTeamMember) {
    throw new CoreError(
      'APPROVAL_DENIED',
      '仅主会话可修改目标（Goal），子代理、团队成员或支线对话禁止篡改主会话目标。',
      { recoverable: true, detail: 'goal_manage_main_session_only' },
    );
  }

  const writeGoal = (patch: {
    objective: string | null;
    status?: 'active' | 'paused' | 'done';
    continuation?: boolean;
    maxRounds?: number;
  }): SessionGoal | null => {
    if (runtime.service.setSessionGoal) {
      const res = runtime.service.setSessionGoal({
        sessionId: session.id,
        ...patch,
      });
      if (res && typeof res === 'object' && 'objective' in res) {
        return res as SessionGoal;
      }
      return typeof storage.getSessionGoal === 'function' ? storage.getSessionGoal(session.id) : null;
    }
    if (typeof storage.setSessionGoal === 'function') {
      return storage.setSessionGoal(session.id, patch);
    }
    throw new CoreError('UNSUPPORTED', '当前宿主未提供目标管理能力', { recoverable: true });
  };

  if (action === 'set') {
    const objective = typeof obj.objective === 'string' ? obj.objective.trim() : '';
    if (!objective) {
      throw validationError('goal_manage(set) 必须提供非空目标描述 objective');
    }
    if (objective.length > MAX_GOAL_OBJECTIVE_CHARS) {
      throw validationError(`goal_manage(set) 目标描述不能超过 ${MAX_GOAL_OBJECTIVE_CHARS} 字`);
    }
    let maxRounds: number | undefined;
    if (obj.maxRounds !== undefined) {
      if (typeof obj.maxRounds !== 'number' || !Number.isInteger(obj.maxRounds) || obj.maxRounds < 1 || obj.maxRounds > 100) {
        throw validationError('goal_manage(set) 参数 maxRounds 必须为 1–100 的整数');
      }
      maxRounds = obj.maxRounds;
    }
    const resolvedMaxRounds =
      maxRounds ??
      (existing && existing.objective === objective ? existing.maxRounds : undefined) ??
      options.defaultMaxRounds?.() ??
      DEFAULT_GOAL_MAX_ROUNDS;
    const continuation = obj.continuation !== false;
    const updated = writeGoal({
      objective,
      status: 'active',
      continuation,
      maxRounds: resolvedMaxRounds,
    });
    options.port?.notifyUiAction?.({
      kind: 'goal_changed',
      sessionId: session.id,
      action: 'set',
      objective: updated?.objective ?? objective,
      maxRounds: updated?.maxRounds ?? resolvedMaxRounds,
    });
    return {
      ok: true,
      action,
      goal: serializeGoal(updated),
    };
  }

  if (action === 'pause' || action === 'resume') {
    if (!existing) {
      throw validationError('当前会话尚未设置目标，无法暂停或恢复');
    }
    const resume = action === 'resume';
    const updated = writeGoal({
      objective: existing.objective,
      status: resume ? 'active' : 'paused',
      continuation: resume,
      maxRounds: existing.maxRounds ?? options.defaultMaxRounds?.() ?? DEFAULT_GOAL_MAX_ROUNDS,
    });
    options.port?.notifyUiAction?.({
      kind: 'goal_changed',
      sessionId: session.id,
      action,
      objective: updated?.objective ?? existing.objective,
      maxRounds: updated?.maxRounds ?? existing.maxRounds ?? DEFAULT_GOAL_MAX_ROUNDS,
    });
    return {
      ok: true,
      action,
      goal: serializeGoal(updated),
    };
  }

  writeGoal({ objective: null });
  options.port?.notifyUiAction?.({
    kind: 'goal_changed',
    sessionId: session.id,
    action: 'clear',
    objective: null,
  });
  return {
    ok: true,
    action: 'clear',
    goal: null,
  };
}

export interface ScratchpadManagePort {
  listNotes(archived: boolean): ScratchpadNote[];
  saveNote(input: {
    id?: string;
    content: string;
    color?: ScratchpadColor;
    pinned?: boolean;
    archived?: boolean;
    sortOrder?: number;
    projectId?: string | null;
    sessionId?: string | null;
  }): ScratchpadNote;
}

function serializeNote(note: ScratchpadNote): JsonObject {
  return {
    id: note.id,
    title: deriveNoteTitle(note.content),
    content: note.content,
    color: note.color,
    pinned: note.pinned,
    archived: note.archivedAt !== null,
    updatedAt: note.updatedAt,
  };
}

export async function runScratchpadManageTool(
  rawArgs: unknown,
  context: ToolExecutionContext,
  scratchpad: ScratchpadManagePort | null,
  port: HarnessActionPort | null,
  sessionProjectId: string | null,
): Promise<JsonObject> {
  const obj = asPlainObject(rawArgs, 'scratchpad_manage');
  const action = obj.action;
  if (action === 'delete') {
    throw validationError('scratchpad_manage 禁止永久删除便签，请改用 archive 软归档以便随时恢复');
  }
  if (action !== 'list' && action !== 'create' && action !== 'update' && action !== 'archive') {
    throw validationError('scratchpad_manage 参数 action 只能是 list / create / update / archive');
  }
  if (!scratchpad) {
    throw new CoreError('UNSUPPORTED', '当前宿主未接入便签墙存储', { recoverable: true });
  }

  if (action === 'list') {
    const includeArchived = obj.includeArchived === true;
    const active = scratchpad.listNotes(false);
    const archived = scratchpad.listNotes(true);
    const items = (includeArchived ? [...active, ...archived] : active).slice(0, 50);
    return {
      ok: true,
      action,
      activeCount: active.length,
      archivedCount: archived.length,
      notes: items.map(serializeNote),
    };
  }

  const validateColor = (rawColor: unknown): ScratchpadColor | undefined => {
    if (rawColor === undefined) return undefined;
    if (typeof rawColor !== 'string' || !SCRATCHPAD_COLOR_SET.has(rawColor)) {
      throw validationError(`便签颜色不合法，允许值：${SCRATCHPAD_COLORS.join(', ')}`);
    }
    return rawColor as ScratchpadColor;
  };

  if (action === 'create') {
    const content = typeof obj.content === 'string' ? obj.content.trim() : '';
    if (!content) {
      throw validationError('scratchpad_manage(create) 必须提供非空 content');
    }
    if (content.length > MAX_SCRATCHPAD_CONTENT_CHARS) {
      throw validationError(`便签内容不能超过 ${MAX_SCRATCHPAD_CONTENT_CHARS} 字符`);
    }
    const color = validateColor(obj.color) ?? DEFAULT_SCRATCHPAD_COLOR;
    const pinned = obj.pinned === true;
    const saved = scratchpad.saveNote({
      content,
      color,
      pinned,
      projectId: sessionProjectId,
      sessionId: context.sessionId,
    });
    port?.notifyUiAction?.({
      kind: 'scratchpad_changed',
      action: 'create',
      noteId: saved.id,
      title: deriveNoteTitle(saved.content),
    });
    return {
      ok: true,
      action,
      note: serializeNote(saved),
    };
  }

  const noteId = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!noteId) {
    throw validationError(`scratchpad_manage(${action}) 必须提供便签 id`);
  }
  const allNotes = [...scratchpad.listNotes(false), ...scratchpad.listNotes(true)];
  const existing = allNotes.find((n) => n.id === noteId);
  if (!existing) {
    throw notFound('ScratchpadNote', noteId);
  }

  if (action === 'archive') {
    const saved = scratchpad.saveNote({
      id: existing.id,
      content: existing.content,
      color: existing.color,
      pinned: existing.pinned,
      sortOrder: existing.sortOrder,
      projectId: existing.projectId,
      sessionId: existing.sessionId,
      archived: true,
    });
    port?.notifyUiAction?.({
      kind: 'scratchpad_changed',
      action: 'archive',
      noteId: saved.id,
      title: deriveNoteTitle(saved.content),
      previousArchived: existing.archivedAt !== null,
    });
    return {
      ok: true,
      action,
      note: serializeNote(saved),
    };
  }

  // update
  let nextContent = existing.content;
  if (obj.content !== undefined) {
    if (typeof obj.content !== 'string' || !obj.content.trim()) {
      throw validationError('scratchpad_manage(update) 参数 content 必须为非空字符串');
    }
    if (obj.content.trim().length > MAX_SCRATCHPAD_CONTENT_CHARS) {
      throw validationError(`便签内容不能超过 ${MAX_SCRATCHPAD_CONTENT_CHARS} 字符`);
    }
    nextContent = obj.content.trim();
  }
  const nextColor = validateColor(obj.color) ?? existing.color;
  const nextPinned = typeof obj.pinned === 'boolean' ? obj.pinned : existing.pinned;
  const nextArchived = typeof obj.archived === 'boolean' ? obj.archived : existing.archivedAt !== null;
  const saved = scratchpad.saveNote({
    id: existing.id,
    content: nextContent,
    color: nextColor,
    pinned: nextPinned,
    sortOrder: existing.sortOrder,
    projectId: existing.projectId,
    sessionId: existing.sessionId,
    archived: nextArchived,
  });
  port?.notifyUiAction?.({
    kind: 'scratchpad_changed',
    action: 'update',
    noteId: saved.id,
    title: deriveNoteTitle(saved.content),
    previousArchived: existing.archivedAt !== null,
  });
  return {
    ok: true,
    action,
    note: serializeNote(saved),
  };
}
