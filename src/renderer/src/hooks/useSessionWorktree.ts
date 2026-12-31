import { t } from '@shared/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AttachmentInput,
  PermissionMode,
  Project,
  Session,
  SessionDetail,
  WorkMode,
} from '@shared/contracts';
import { deriveCleanSessionTitleFromChips } from '@shared/composer-chips';
import {
  getBridgeOrNull,
  saveNewSessionDraft,
  setLiveNewSessionDraftSnapshot,
} from '@renderer/services/host-bridge';
import { createEmptyDetail } from '@renderer/services/app-session-helpers';
import { persistActiveProjectId } from '@renderer/services/active-selection';
import { patchMain as layoutPatchMain } from '@renderer/services/workbench-layout-client';
import {
  clearLiveMountedNewSessionAttachments,
  clearLivePendingNewSessionDraftAttachments,
  setLiveFullNewSessionDraftSnapshot,
  setLiveSessionDraftSnapshot,
} from '../services/initial-send-recovery';
import { type useSessionState } from './useSessionController';
import { type useComposerModel } from './useComposerModel';
import { type useComposerDrafts } from './useComposerDrafts';

/**
 * 会话独立 Git Worktree（B3-2）。
 *
 * 宿主契约由内核端实现，这里只按签名调用：
 * - `inspectProjectGit(projectId)` → `{ isGitRepo, rootPath }`
 * - `createSessionInWorktree({ projectId, branch, title?, permissionMode?, workMode? })` → `{ session, worktree }`
 * - `cleanupSessionWorktree({ sessionId, force })` → `worktree | null`
 * - `getSessionWorktree(sessionId)` → `worktree | null`
 *
 * 关键约束：
 * 1. 延迟建仓：弹窗只记下分支名，真正建 Worktree 与会话发生在首条消息提交时；失败不建会话、不丢草稿。
 * 2. force 只在用户确认后：先按 force=false 清理，宿主因未提交改动拒绝时才弹二次确认，确认后才发 force=true。
 * 3. 异步回执防串台：探测按项目、详情按会话各自带序号，只认最后一次发起的回执。
 */
export interface SessionWorktreeInfo {
  sessionId: string;
  path: string;
  branch: string;
  mainRepo: string;
  createdAt: string;
  cleanedAt: string | null;
}

export interface ProjectGitInspection {
  isGitRepo: boolean;
  rootPath: string;
}

export interface CreateSessionInWorktreeInput {
  projectId: string;
  branch: string;
  title?: string;
  permissionMode?: PermissionMode;
  workMode?: WorkMode;
}

export interface CreateSessionInWorktreeResult {
  session: Session;
  worktree: SessionWorktreeInfo;
}

export interface WorktreeBridge {
  inspectProjectGit?: (projectId: string) => Promise<ProjectGitInspection>;
  createSessionInWorktree?: (
    input: CreateSessionInWorktreeInput,
  ) => Promise<CreateSessionInWorktreeResult>;
  cleanupSessionWorktree?: (input: {
    sessionId: string;
    force: boolean;
  }) => Promise<SessionWorktreeInfo | null>;
  getSessionWorktree?: (sessionId: string) => Promise<SessionWorktreeInfo | null>;
}

export function getWorktreeBridge(): WorktreeBridge | null {
  const bridge = getBridgeOrNull();
  return bridge ? (bridge as unknown as WorktreeBridge) : null;
}

/** 分支名长度上限：超长会撑爆宿主路径预算，这里先给人话拦截。 */
export const MAX_WORKTREE_BRANCH_LENGTH = 100;

const BRANCH_FORBIDDEN_CHARS = /[~^:?*[\\\s]/;

function hasControlChars(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** 生成一个可直接用的分支名（保留 feat/foo 这类斜杠形态）。 */
export function generateWorktreeBranchName(now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  let suffix: string;
  try {
    const bytes = new Uint8Array(3);
    globalThis.crypto?.getRandomValues?.(bytes);
    suffix = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    suffix = '';
  }
  if (!suffix) suffix = Math.random().toString(16).slice(2, 8).padEnd(6, '0');
  return `jiushililu/${stamp}-${suffix}`;
}

/** 分支名校验：返回人话原因；通过则返回 null。宿主 check-ref-format 仍是最终裁决。 */
export function validateWorktreeBranchName(raw: string): string | null {
  const branch = raw.trim();
  if (!branch) return t('errors.hookBranchRequired');
  if (branch.length > MAX_WORKTREE_BRANCH_LENGTH) {
    return t('errors.hookBranchTooLong', { limit: MAX_WORKTREE_BRANCH_LENGTH });
  }
  if (branch === '@') return t('errors.hookBranchAtOnly');
  if (BRANCH_FORBIDDEN_CHARS.test(branch) || hasControlChars(branch)) {
    return t('errors.hookBranchInvalidCharacter');
  }
  if (branch.includes('..') || branch.includes('@{')) return t('errors.hookBranchInvalidSequence');
  if (branch.startsWith('-') || branch.startsWith('/')) return t('errors.hookBranchInvalidStart');
  if (branch.endsWith('/') || branch.endsWith('.')) return t('errors.hookBranchInvalidEnd');
  if (branch.includes('//')) return t('errors.hookBranchDoubleSlash');
  if (branch.endsWith('.lock')) return t('errors.hookBranchLockSuffix');
  return null;
}

/** 宿主因「副本里有未提交改动」拒绝清理：需要二次确认后再发 force。 */
export function isWorktreeDirtyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof candidate.code === 'string' ? candidate.code.toUpperCase() : '';
  if (code.includes('DIRTY') || code.includes('UNCOMMITTED') || code.includes('WORKTREE_CHANGES')) {
    return true;
  }
  const name = typeof candidate.name === 'string' ? candidate.name : '';
  if (/dirty|uncommitted/i.test(name)) return true;
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  return /未提交|uncommitted|dirty|local changes/i.test(message);
}

/** 把宿主错误转成用户能看懂的一句话（不吐堆栈与内部键名）。 */
export function describeWorktreeError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) return err.message.trim();
  if (typeof err === 'string' && err.trim().length > 0) return err.trim();
  return t('errors.hookWorktreeFailed');
}

export interface PendingWorktreeRequest {
  projectId: string;
  projectName: string;
  branch: string;
}

export interface WorktreeDialogState {
  projectId: string;
  projectName: string;
  /** 保留用户上次输入：校验失败或宿主拒绝后回到弹窗时不丢。 */
  branch: string;
  /** 宿主拒绝原因（就地提示）；本地校验错误由弹窗自己给。 */
  error: string | null;
}

export type WorktreeCleanupOutcome =
  | { status: 'cleaned'; worktree: SessionWorktreeInfo | null }
  | { status: 'dirty'; message: string }
  | { status: 'failed'; message: string }
  | { status: 'unavailable'; message: string };

export interface UseSessionWorktreeOptions {
  /** 新建页当前是否选中了协作队伍：与独立 Worktree 互斥。 */
  collaborationSelectionActive: boolean;
  /** 已有会话的发送入口（复用队列、恢复与草稿语义）。 */
  sendInActiveSession: (text: string, attachments?: AttachmentInput[]) => Promise<void>;
}

export function useSessionWorktree(
  sessionState: ReturnType<typeof useSessionState>,
  modelState: ReturnType<typeof useComposerModel>,
  drafts: ReturnType<typeof useComposerDrafts>,
  options: UseSessionWorktreeOptions,
) {
  const {
    appInstanceTokenRef, appMountedRef, activeProjectId, activeSessionId, activeSessionIdRef,
    activeDetailRef, setActiveDetail, setActiveProjectId, setActiveSessionId, setSessionLoading,
    setSessions, projects,
  } = sessionState;
  const { newSessionPermission, newSessionWorkMode } = modelState;
  const {
    liveNewSessionDraftAttachmentPathsRef, newSessionDraftPendingFlushRef, newSessionDraftRef,
    newSessionDraftTouchedRef, sessionDraftsRef, setNewSessionDraft, setSessionDrafts,
  } = drafts;
  const { collaborationSelectionActive, sendInActiveSession } = options;

  const [gitStatus, setGitStatus] = useState<Record<string, boolean>>({});
  const [pending, setPending] = useState<PendingWorktreeRequest | null>(null);
  const [dialog, setDialog] = useState<WorktreeDialogState | null>(null);
  const [creating, setCreating] = useState(false);
  const [activeWorktree, setActiveWorktree] = useState<SessionWorktreeInfo | null>(null);
  const [worktreeLoading, setWorktreeLoading] = useState(false);

  const inspectSeqRef = useRef(new Map<string, number>());
  const worktreeSeqRef = useRef(0);
  const creatingRef = useRef(false);
  const cleanupBusyRef = useRef(false);

  const bridgeSupported = Boolean(getWorktreeBridge()?.createSessionInWorktree);

  const inspectProjectGit = useCallback(async (projectId: string): Promise<boolean | undefined> => {
    const bridge = getWorktreeBridge();
    if (!bridge?.inspectProjectGit) return undefined;
    const seq = (inspectSeqRef.current.get(projectId) ?? 0) + 1;
    inspectSeqRef.current.set(projectId, seq);
    try {
      const result = await bridge.inspectProjectGit(projectId);
      if (inspectSeqRef.current.get(projectId) !== seq) return undefined;
      const isGitRepo = result?.isGitRepo === true;
      setGitStatus((prev) => (prev[projectId] === isGitRepo ? prev : { ...prev, [projectId]: isGitRepo }));
      return isGitRepo;
    } catch {
      // 探测失败按「不是仓库」处理：入口不出现，不打扰用户。
      if (inspectSeqRef.current.get(projectId) === seq) {
        setGitStatus((prev) => (prev[projectId] === false ? prev : { ...prev, [projectId]: false }));
      }
      return false;
    }
  }, []);

  const projectIdsKey = useMemo(() => projects.map((project) => project.id).join('|'), [projects]);
  useEffect(() => {
    const bridge = getWorktreeBridge();
    if (!bridge?.inspectProjectGit) return;
    for (const project of projects) {
      if (project.id in gitStatus) continue;
      void inspectProjectGit(project.id);
    }
    // gitStatus 变化会再次进入本副作用；已探测过的项目不会重复请求。
  }, [projectIdsKey, gitStatus, inspectProjectGit, projects]);

  const isGitProject = useCallback(
    (projectId: string | null | undefined): boolean | undefined =>
      projectId ? gitStatus[projectId] : undefined,
    [gitStatus],
  );

  const gitProjectIds = useMemo(
    () => projects.filter((project) => gitStatus[project.id] === true).map((project) => project.id),
    [projects, gitStatus],
  );

  const openDialog = useCallback((project: Project) => {
    setDialog((prev) => ({
      projectId: project.id,
      projectName: project.name,
      branch: prev?.projectId === project.id ? prev.branch : '',
      error: null,
    }));
  }, []);

  const closeDialog = useCallback(() => {
    setDialog(null);
  }, []);

  const confirmDialog = useCallback(
    (branch: string) => {
      if (!dialog) return;
      setPending({
        projectId: dialog.projectId,
        projectName: dialog.projectName,
        branch: branch.trim(),
      });
      setDialog(null);
    },
    [dialog],
  );

  const cancelPending = useCallback(() => {
    setPending(null);
  }, []);

  const refreshActiveWorktree = useCallback(
    async (sessionId: string | null) => {
      const bridge = getWorktreeBridge();
      if (!sessionId || !bridge?.getSessionWorktree) {
        setActiveWorktree(null);
        setWorktreeLoading(false);
        return;
      }
      const seq = ++worktreeSeqRef.current;
      setWorktreeLoading(true);
      try {
        const info = await bridge.getSessionWorktree(sessionId);
        if (worktreeSeqRef.current !== seq || activeSessionIdRef.current !== sessionId) return;
        setActiveWorktree(info ?? null);
      } catch {
        if (worktreeSeqRef.current !== seq || activeSessionIdRef.current !== sessionId) return;
        setActiveWorktree(null);
      } finally {
        if (worktreeSeqRef.current === seq) setWorktreeLoading(false);
      }
    },
    [activeSessionIdRef],
  );

  useEffect(() => {
    void refreshActiveWorktree(activeSessionId);
  }, [activeSessionId, refreshActiveWorktree]);

  const createAndSend = useCallback(
    async (text: string, attachments?: AttachmentInput[]): Promise<void> => {
      const request = pending;
      if (!request) return;
      // 防连点：同一分支只允许一次在途创建。
      if (creatingRef.current) return;
      const bridge = getWorktreeBridge();
      if (!bridge?.createSessionInWorktree) {
        throw new Error(t('errors.hookWorktreeSessionUnavailable'));
      }
      if (collaborationSelectionActive) {
        throw new Error(t('errors.hookWorktreeTeamConflict'));
      }
      if (activeProjectId !== request.projectId) {
        // 弹窗绑定的是另一个项目：绝不静默把副本建到当前项目上。
        const mismatch = new Error(
          t('errors.hookWorktreeProjectMismatch', { project: request.projectName }),
        );
        setDialog({
          projectId: request.projectId,
          projectName: request.projectName,
          branch: request.branch,
          error: mismatch.message,
        });
        throw mismatch;
      }
      creatingRef.current = true;
      setCreating(true);
      let created: CreateSessionInWorktreeResult;
      try {
        created = await bridge.createSessionInWorktree({
          projectId: request.projectId,
          branch: request.branch,
          title: deriveCleanSessionTitleFromChips(text, 36) || t('errors.hookNewSession'),
          permissionMode: newSessionPermission,
          workMode: newSessionWorkMode,
        });
      } catch (err) {
        // 未建会话：回到弹窗就地说明原因并保留分支名与草稿，由输入台按「未受理」恢复正文与附件。
        setDialog({
          projectId: request.projectId,
          projectName: request.projectName,
          branch: request.branch,
          error: describeWorktreeError(err),
        });
        throw err;
      } finally {
        creatingRef.current = false;
        setCreating(false);
      }

      const session = created.session;
      const detail: SessionDetail = createEmptyDetail(session);
      // 提交期间用户又打了一段：留在新建页草稿里，不随本次首发一起丢。
      const pendingSecondDraftText = newSessionDraftRef.current;
      newSessionDraftTouchedRef.current = true;
      newSessionDraftPendingFlushRef.current = false;
      if (pendingSecondDraftText.length === 0) {
        newSessionDraftRef.current = '';
        setLiveFullNewSessionDraftSnapshot('');
        setLiveNewSessionDraftSnapshot('');
        setNewSessionDraft('');
        saveNewSessionDraft('');
      } else {
        setLiveFullNewSessionDraftSnapshot(pendingSecondDraftText);
        setLiveNewSessionDraftSnapshot(pendingSecondDraftText);
        saveNewSessionDraft(pendingSecondDraftText);
      }
      liveNewSessionDraftAttachmentPathsRef.current = [];
      clearLiveMountedNewSessionAttachments(appInstanceTokenRef.current);
      clearLivePendingNewSessionDraftAttachments();

      setPending(null);
      setActiveWorktree(created.worktree ?? null);
      if (!appMountedRef.current) return;
      const createdProjectId = session.projectId ?? request.projectId;
      persistActiveProjectId(createdProjectId);
      setActiveProjectId(createdProjectId);
      activeSessionIdRef.current = session.id;
      activeDetailRef.current = detail;
      setActiveSessionId(session.id);
      setActiveDetail(detail);
      setSessionLoading(false);
      // 布局真源在主进程：新建会话同样回写 sessionId，否则浏览器面板归属校验拿不到会话。
      void layoutPatchMain({ sessionId: session.id }).catch(() => {});

      setLiveSessionDraftSnapshot(session.id, text);
      sessionDraftsRef.current = { ...sessionDraftsRef.current, [session.id]: text };
      setSessionDrafts((prev) => ({ ...prev, [session.id]: text }));

      try {
        const list = await getBridgeOrNull()?.listSessions?.(null);
        if (list && activeSessionIdRef.current === session.id) setSessions(list);
      } catch {
        // 列表刷新失败不影响本次发送，后续事件会再次同步。
      }

      await sendInActiveSession(text, attachments);
    },
    [
      activeDetailRef, activeProjectId, activeSessionIdRef, appInstanceTokenRef, appMountedRef,
      collaborationSelectionActive, liveNewSessionDraftAttachmentPathsRef,
      newSessionDraftPendingFlushRef, newSessionDraftRef, newSessionDraftTouchedRef,
      newSessionPermission, newSessionWorkMode, pending, sendInActiveSession, sessionDraftsRef,
      setActiveDetail, setActiveProjectId, setActiveSessionId, setNewSessionDraft,
      setSessionDrafts, setSessionLoading, setSessions,
    ],
  );

  const cleanupWorktree = useCallback(
    async (input: { sessionId: string; force: boolean }): Promise<WorktreeCleanupOutcome> => {
      const bridge = getWorktreeBridge();
      if (!bridge?.cleanupSessionWorktree) {
        return { status: 'unavailable', message: t('errors.hookWorktreeCleanupUnavailable') };
      }
      if (cleanupBusyRef.current) {
        return { status: 'failed', message: t('errors.hookWorktreeCleanupInProgress') };
      }
      cleanupBusyRef.current = true;
      try {
        const result = await bridge.cleanupSessionWorktree(input);
        if (activeSessionIdRef.current === input.sessionId) {
          setActiveWorktree(result ?? null);
        }
        void refreshActiveWorktree(input.sessionId);
        return { status: 'cleaned', worktree: result ?? null };
      } catch (err) {
        if (!input.force && isWorktreeDirtyError(err)) {
          return { status: 'dirty', message: t('errors.hookWorktreeDirty') };
        }
        return { status: 'failed', message: describeWorktreeError(err) };
      } finally {
        cleanupBusyRef.current = false;
      }
    },
    [activeSessionIdRef, refreshActiveWorktree],
  );

  const worktreeCleaned = Boolean(activeWorktree?.cleanedAt);

  return {
    bridgeSupported,
    gitProjectIds,
    isGitProject,
    inspectProjectGit,
    dialog,
    openDialog,
    closeDialog,
    confirmDialog,
    pending,
    cancelPending,
    creating,
    createAndSend,
    activeWorktree,
    worktreeLoading,
    worktreeCleaned,
    refreshActiveWorktree,
    cleanupWorktree,
  };
}
