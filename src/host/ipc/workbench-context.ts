import { t } from '../../shared/i18n/index.js';
import fs from 'node:fs';
import path from 'node:path';
import { notFound, validationError } from '../../core/errors.js';
import { isPathSameOrInside } from '../../core/paths.js';
import {
  evaluatePath,
  isExtraRootAllowlisted,
  isWorkspaceSqlitePreviewAllowed,
  type PathEvaluation,
  type PathPolicyConfig,
} from '../../core/security/index.js';
import type { Session } from '../../shared/contracts.js';
import type { SessionService } from '../../core/session-service.js';
import type { DesktopHostActions } from '../ipc-router.js';
import { isPathInsideWorkspace } from './workbench-files.js';

/** 工作台目标路径判定入参（逐项对齐根路由原口径，不增不减）。 */
export interface WorkbenchTargetOptions {
  mustExist: boolean;
  forbidWorkspaceRoot?: boolean;
  writable?: boolean;
  allowUserSqlitePreview?: boolean;
}

/** 工作台目标路径判定结果。 */
export interface WorkbenchTarget {
  session: Pick<Session, 'workspaceRoot' | 'permissionMode'>;
  ev: PathEvaluation;
  canonicalPath: string;
  authorizedRoot: string;
}

/**
 * 工作台上下文需要的宿主动作：路径策略与额外可访问目录。
 *
 * 用 `Pick` 取根路由既有公开类型，避免同一组方法在两处各写一份声明后漂移。
 */
export type WorkbenchContextHostActions = Pick<
  DesktopHostActions,
  'pathPolicy' | 'getExtraRoots' | 'getPathPolicy'
>;

export interface WorkbenchContext {
  /** 工作台路径安全策略（宿主未提供时的兜底口径）。 */
  getPathPolicy(): PathPolicyConfig;
  /** 目标路径判定：跨区 → 受保护 → 只读范围写入拦截 → 存在性 → 工作区根保护。 */
  evaluateWorkspaceTarget(
    sessionId: string,
    rawTargetPath: string,
    opts: WorkbenchTargetOptions,
  ): WorkbenchTarget;
}

/**
 * 构造工作台路径上下文（策略 + 目标判定）。
 *
 * 为什么单独成模块：路径策略与目标判定是工作台文件操作、预览、导入共用的**同一套安全口径**，
 * 散落在各注册函数里各写一份必然漂移。判定本身无状态（每次现读会话与可访问目录），
 * 因此多处构造互不影响。
 */
export function createWorkbenchContext(
  service: Pick<SessionService, 'storage'>,
  hostActions: WorkbenchContextHostActions,
): WorkbenchContext {
  const basePolicy: PathPolicyConfig = hostActions.pathPolicy ?? {
    protectUserSsh: true,
    protectUserCredentialDirs: true,
    blockVaultPaths: true,
    // 默认不保护任何 Vault 路径：与 runtime-options 同一口径（开源仓库不带私有目录）。
    vaultPaths: [],
  };

  const getPathPolicy = () => hostActions.getPathPolicy?.() ?? {
    ...basePolicy,
    extraRoots: hostActions.getExtraRoots?.() ?? basePolicy.extraRoots,
  };

  const evaluateWorkspaceTarget = (
    sessionId: string,
    rawTargetPath: string,
    opts: WorkbenchTargetOptions,
  ): WorkbenchTarget => {
    const session = service.storage.getSession(sessionId);
    if (!session) {
      throw notFound('Session', sessionId);
    }
    // 实时读取设置策略。永久目录允许工作台跨区读取，isCrossWorkspace 仍表示真实的工作区边界。
    const policy = getPathPolicy();
    const extraRoots = policy.extraRoots ?? [];
    const ev = evaluatePath(rawTargetPath, session.workspaceRoot, policy);
    if (!ev.ok || !ev.canonicalRealPath || !ev.workspaceRootReal) {
      throw validationError(t('errors.host.pathInvalid', { reason: ev.reason ?? 'invalid_path' }));
    }
    /**
     * **顺序契约（verifier P1-c，不可调换）**：
     * ① `evaluatePath` 先给出全部判定（含 isCrossWorkspace / isProtectedPath）；
     * ② 普通跨区判定 → ③ 受保护判定（含跨区 L0）→ ④ 只读范围写入拦截。
     *
     * 为什么受保护判定必须在「可读范围写入拦截」之前：若用户将私有存储目录等受保护路径
     * 加入了白名单，写入/修改必须直接报「受保护路径」，绝不能误导性地提示「在可读范围内」。
     */
    const allowlistedHere =
      extraRoots.length > 0 && isExtraRootAllowlisted(ev.canonicalRealPath, policy);
    if (ev.isCrossWorkspace && !allowlistedHere && ev.pathTier !== 'L0') {
      throw validationError(t('errors.host.pathOutsideWorkspace'));
    }
    /**
     * 受保护路径**绝对优先**：vault / 凭证 / 数据目录 / 受保护系统目录，
     * 即便落在白名单内也一律拒。白名单是「允许碰」，不是「允许碰任何东西」。
     */
    if (ev.isProtectedPath || ev.isVaultPath) {
      const allowSqliteUiReadOnly =
        opts.allowUserSqlitePreview === true &&
        ev.pathTier === 'L3' &&
        !opts.writable &&
        !ev.isVaultPath &&
        !ev.isHardHostBoundary &&
        isWorkspaceSqlitePreviewAllowed(ev.canonicalRealPath, policy);
      if (!allowSqliteUiReadOnly) {
        throw validationError(
          t('errors.host.pathProtected', { reason: ev.protectedReason ?? t('errors.hostStage.protectedPath') }),
        );
      }
    }
    if (opts.writable && !isPathInsideWorkspace(ev.canonicalRealPath, ev.workspaceRootReal)) {
      if (allowlistedHere) {
        const dir = path.dirname(ev.canonicalRealPath);
        throw validationError(
          t('errors.host.pathReadOnly', { directory: dir }),
        );
      }
      throw validationError(t('errors.host.pathWriteOutsideWorkspace'));
    }
    if (opts.mustExist && !ev.exists) {
      throw notFound('Path', rawTargetPath);
    }
    if (opts.forbidWorkspaceRoot) {
      const normTarget =
        process.platform === 'win32'
          ? ev.canonicalRealPath.toLowerCase()
          : ev.canonicalRealPath;
      const normRoot =
        process.platform === 'win32'
          ? ev.workspaceRootReal.toLowerCase()
          : ev.workspaceRootReal;
      if (normTarget === normRoot) {
        throw validationError(t('errors.host.pathWorkspaceRoot'));
      }
    }
    let matchedExtraRoot: string | null = null;
    if (allowlistedHere && !isPathInsideWorkspace(ev.canonicalRealPath, ev.workspaceRootReal)) {
      for (const root of extraRoots) {
        if (!root || !root.trim()) continue;
        try {
          const canonicalRoot = fs.existsSync(root)
            ? fs.realpathSync.native(root)
            : path.resolve(root);
          if (isPathSameOrInside(ev.canonicalRealPath, canonicalRoot)) {
            matchedExtraRoot = canonicalRoot;
            break;
          }
        } catch {
          continue;
        }
      }
    }
    const authorizedRoot = matchedExtraRoot ?? ev.workspaceRootReal ?? session.workspaceRoot;
    return { session, ev, canonicalPath: ev.canonicalRealPath, authorizedRoot };
  };

  return { getPathPolicy, evaluateWorkspaceTarget };
}
