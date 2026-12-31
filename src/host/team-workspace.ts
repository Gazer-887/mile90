import { t } from '../shared/i18n/index.js';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validationError } from '../core/errors.js';
import {
  assertStorageWorkspaceSeparation,
  isPathSameOrInside,
  resolveCanonicalPath,
} from '../core/paths.js';
import { classifyPathTier, classifyProtectedPath, type PathPolicyConfig } from '../core/security/index.js';
import {
  parseSessionWorktreeInfo,
  sessionWorktreeStateKey,
  type ProjectGitInfo,
  type SessionWorktreeInfo,
  type TeamWorkspaceMode,
} from '../shared/contracts.js';

/**
 * 团队工作区隔离（M4 切片 5）：git 副本的创建、释放与合并。
 *
 * 为什么单独成宿主模块而不是塞进 TeamService：
 * - 这里全是「外部命令 + 磁盘」的副作用，需要真 git 才能验证；内核服务要保持可用假存储/假运行器跑单测。
 * - 副本路径、git 探测、进程与文件锁都依赖宿主环境（PATH、盘符、dataDir），内核层不该知道这些。
 * - 内核只经 `provisionWorkspace` / `releaseWorkspace` / `mergeMemberBranch` 三个函数点接线，签名窄到可以一眼看完。
 *
 * 计划书钉死的口径（P0-2 / P1-7）：
 * - `share` = `git worktree add`（同仓多工作树，对象库共享，磁盘最省）；
 * - `branch` = `git clone --local --no-hardlinks`（物理副本，对象库不共享，最隔离）；
 * - **副本必须落在数据目录之外**：存储隔离铁闸禁止工作区落在 dataDir 内，落在里面会直接抛隔离错；
 *   默认根 = dataDir 的父目录（`<data-dir>` → 同级的 `JiushililuTeamWorkspaces`），可用 local-config 的
 *   `teamWorkspaceRoot` 覆盖（覆盖值由宿主读配置后传进来，本模块只认入参）。
 * - 没装 git / 非 git 目录 → **降级 inherit** 并返回 notice，由调用方留系统行告知（不静默失败）；
 * - 所有 git 调用都带 `core.longpaths=true`，副本内也写死该配置，防 Windows MAX_PATH 截断；
 * - provisioning 首版 = 按需 `npm install`（clone/worktree 只带已跟踪文件，node_modules 不在副本里），
 *   首版不做 junction（会撞 path-guard 的反链接闸），登记为后续优化；
 * - kill 只删**应用自生成目录**（根之内的子目录，且过受保护路径复核），绝不碰别处；
 * - 合并只在本地做，冲突或主副本脏工作区**如实报错交人**，永不 push。
 */

/** 副本根目录名：dataDir 的父目录下同名的平级目录（`<data-dir>` → 同级的 `JiushililuTeamWorkspaces`）。 */
export const TEAM_WORKSPACE_ROOT_DIR_NAME = 'JiushililuTeamWorkspaces';

/** 成员分支前缀：合并时按它找回成员分支；带 team 前缀避免与用户自有分支撞名。 */
export const TEAM_WORKSPACE_BRANCH_PREFIX = 'jsll/team';

/** git 单次调用超时：clone 大仓可能十几秒，给足 120s；npm install 另算。 */
const GIT_TIMEOUT_MS = 120_000;
/** npm install 超时：首版按需安装如实提示耗时，这里给 10 分钟硬上限。 */
const NPM_INSTALL_TIMEOUT_MS = 10 * 60_000;

/**
 * kill 前「未提交改动」探测的硬超时（毫秒）。
 *
 * 为什么这条探测是**同步且有界**的：`TeamService.releaseWorkspace` 钩子是同步签名
 * （kill 在事务性流程里调用，不能 await），而「有没有活要丢」必须在删之前就知道。
 * `git status --porcelain` 是只读、毫秒级操作；给它 5s 上限，超时就当**未知**处理
 * → 按「可能丢活」拒删（fail-closed）。绝不因为「探测超时」就删掉用户的活。
 *
 * 这与 provision/merge 用 async 的理由不矛盾：那两处是 clone/install/merge 这类
 * 秒级到分钟级的写操作，阻塞主进程不可接受；这里是一次有界只读探测，且是安全判据，
 * 宁可让 kill 多等 ≤5s，也不能让未提交的改动无声消失。
 */
const DIRTY_PROBE_TIMEOUT_MS = 5_000;

/**
 * 副本路径的安全上限（字符数）。
 *
 * 为什么是硬上限而不是「配了 core.longpaths 就万事大吉」：实测（git 2.54.0.windows.1，
 * 本机 Windows 11）目标路径 238 字符时 clone 成功，260 字符时 `clone` 报
 * `Clone succeeded, but checkout failed` —— 仓建出来了但工作树是空的，比直接失败更难查。
 * `core.longpaths=true` 只解决 git 自身读写文件的部分，进程的 cwd 与祖先目录仍受传统 260 限制。
 * 与其留一个「看起来建成了、实际没有代码」的空壳副本，不如在动手前就如实降级并说清原因。
 */
const SAFE_WORKSPACE_PATH_MAX = 240;

/** execFile 的 promise 版（Node 没导出 typed 版本，就地包一层，避免每处各写一遍 new Promise）。 */
const execFileAsync = promisify(execFile) as (
  file: string,
  args: readonly string[],
  options: Record<string, unknown>,
) => Promise<{ stdout: string; stderr: string }>;

export interface GitCommandResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * git 执行端口：默认走系统 git，单测可注入假实现验证降级分支。
 *
 * `env` 只覆盖**这一次调用**的子进程环境（例如合并时补 `GIT_COMMITTER_*`），不写任何 config。
 * 实现必须把它合并进子进程环境，否则依赖它的兜底会静默失效。
 */
export interface GitRunner {
  run(args: string[], cwd: string, env?: Record<string, string>): Promise<GitCommandResult>;
}

/**
 * 系统 git：`execFile` 不经过 shell（无通配符展开、无注入面），输出编码固定 UTF-8。
 *
 * 为什么必须是**异步**：`execFileSync` 会阻塞调用它的线程。Electron 主进程里阻塞一次
 * 就是整个界面无响应（渲染进程等 IPC 回执，用户以为应用卡死）。git 操作会等磁盘/网络，
 * 一律 async，主进程才能在等待期间继续处理事件。
 */
export const systemGitRunner: GitRunner = {
  async run(args, cwd, env) {
    try {
      const { stdout } = await execFileAsync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        ...(env ? { env: { ...process.env, ...env } } : {}),
      });
      return { ok: true, code: 0, stdout, stderr: '' };
    } catch (err) {
      // execFile 在非零退出时 reject，但 stdout/stderr/code 都在 err 上：
      // 统一转成返回值，调用方按 `ok` 判，不用到处 try/catch。
      const e = err as {
        code?: number | string;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      return {
        ok: false,
        code: typeof e.code === 'number' ? e.code : -1,
        stdout: typeof e.stdout === 'string' ? e.stdout : '',
        stderr:
          typeof e.stderr === 'string' && e.stderr.trim()
            ? e.stderr
            : (typeof e.code === 'string' ? e.code : e.message ?? t('errors.teamWorkspace.gitFailed')),
      };
    }
  },
};

/**
 * npm 执行端口：只在「按需安装依赖」时用，单测注入假实现就能断言命令与时长提示。
 * 与 git 同理必须是 async：`npm install` 分钟级，同步跑会让主进程整段时间不响应。
 */
export interface NpmRunner {
  install(cwd: string): Promise<GitCommandResult>;
}

/**
 * 系统 npm：Windows 上 `npm` 是 `.cmd`，Node 18+ 在 shell:false 下拒绝直接执行 `.cmd`，
 * 因此这里显式 shell:true —— 参数是常量 `['install']`，不拼接任何用户输入，没有注入面。
 */
export const systemNpmRunner: NpmRunner = {
  async install(cwd) {
    try {
      const { stdout } = await execFileAsync('npm', ['install'], {
        cwd,
        encoding: 'utf8',
        timeout: NPM_INSTALL_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        shell: process.platform === 'win32',
      });
      return { ok: true, code: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as {
        code?: number | string;
        stdout?: string;
        stderr?: string;
        message?: string;
      };
      return {
        ok: false,
        code: typeof e.code === 'number' ? e.code : -1,
        stdout: typeof e.stdout === 'string' ? e.stdout : '',
        stderr:
          typeof e.stderr === 'string' && e.stderr.trim()
            ? e.stderr
            : (typeof e.code === 'string' ? e.code : e.message ?? t('errors.teamWorkspace.npmInstallFailed')),
      };
    }
  },
};

export interface GitAvailability {
  available: boolean;
  version: string | null;
  /** 不可用时的原因（给系统行用的人话）。 */
  reason: string | null;
}

export interface TeamWorkspaceProvisionInput {
  teamId: string;
  /** 队内唯一成员名（会进目录名与分支名，必须能安全落盘）。 */
  memberName: string;
  /** 队名（可选）：只用于副本提交作者名，让历史可归因到「某队的某成员」。 */
  teamTitle?: string | null;
  /** 请求的模式；inherit 直接返回协调工作区，不建副本。 */
  requestedMode: TeamWorkspaceMode;
  /** 协调会话工作区（git 源仓）。 */
  coordinatorWorkspaceRoot: string;
  /**
   * 建完副本是否顺手 `npm install`。
   * 默认 false：clone/worktree 只带已跟踪文件，装依赖是分钟级动作，必须由用户显式选择（界面如实提示耗时）。
   */
  installDependencies?: boolean;
}

export interface TeamWorkspaceProvisionResult {
  /** 实际生效的模式：降级时为 inherit。 */
  mode: TeamWorkspaceMode;
  /** 调用方请求的模式（用来判断是否发生降级，留系统行要说清楚）。 */
  requestedMode: TeamWorkspaceMode;
  /** 成员的 workspaceRoot：真有副本时是副本路径，降级时是协调会话工作区。 */
  workspacePath: string;
  /** true = 请求 share/branch 但没建成，实际落 inherit。 */
  degraded: boolean;
  /** 需要留言告知的原因/提示（降级原因、npm install 耗时提示）；null = 无话可说。 */
  notice: string | null;
  /** 成员分支名（share/branch 才有，merge 与排查用）；inherit 为 null。 */
  branch: string | null;
}

export interface TeamWorkspaceReleaseInput {
  teamId: string;
  memberName: string;
  workspaceMode: TeamWorkspaceMode;
  workspacePath: string;
}

export interface TeamWorkspaceMergeInput {
  teamId: string;
  memberName: string;
  workspaceMode: TeamWorkspaceMode;
  /** 成员副本路径（share=工作树目录，branch=独立克隆目录）。 */
  memberWorkspacePath: string;
  /** 合并目标：协调会话工作区（主副本）。 */
  mainWorkspaceRoot: string;
}

export interface TeamWorkspaceMergeResult {
  merged: boolean;
  /** 给人看的结论：成功说合并了什么，失败说清原因与下一步（冲突文件、脏工作区、模式不支持）。 */
  message: string;
}

/** 副本的「未提交改动」盘点结果（kill 前的防丢活判据，也供 UI 确认弹窗取数）。 */
export interface TeamWorkspaceDirtyReport {
  ok: boolean;
  /** 未提交改动条目数（status --porcelain 的行数）。 */
  changedCount: number;
  /** 前若干条改动（按 porcelain 原样，含状态位），给确认文案点名用。 */
  files: string[];
  /** ok=false 时的原因（给系统行用的人话）。 */
  detail?: string;
}

/** kill 清理的完整结论：不只说「删了没」，还说清「为什么没删、有多少活会被丢」。 */
export interface TeamWorkspaceReleaseOutcome {
  /** 真正删掉的路径；null = 没删（无需删 / 被安全闸拒绝 / 有未提交改动需确认）。 */
  released: string | null;
  /** true = 有未提交改动，必须由用户确认才能清理（绝不静默蒸发）。 */
  requiresConfirmation: boolean;
  /** 未提交改动条目数（requiresConfirmation 为 true 时有意义）。 */
  dirtyCount: number;
  /** 人话结论（可直接进系统行/确认弹窗）。 */
  message: string;
}

/** kill 清理前的同步预检结果（给同步钩子用，不启子进程）。 */
export interface TeamWorkspacePrecheck {
  /** true = 该副本存在未提交改动，清理会丢活，必须先经用户确认。 */
  dirty: boolean;
  /** 未提交改动条目数（dirty=true 时有意义）。 */
  dirtyCount: number;
  /** 人话警示（可直接写进系统行/确认文案）。 */
  warning: string | null;
}

export interface TeamWorkspaceOptions {
  /** 应用基础数据目录（存储隔离铁闸的 storageDir 口径）。 */
  dataDir: string;
  /** 数据库文件路径（隔离断言的 dbDir 口径）。 */
  dbPath?: string;
  /** 副本根覆盖（local-config 的 teamWorkspaceRoot）；缺省 = dataDir 的父目录下 JiushililuTeamWorkspaces。 */
  rootDir?: string;
  git?: GitRunner;
  npm?: NpmRunner;
  /** 平台（单测可指定）；缺省 process.platform。 */
  platform?: NodeJS.Platform;
}

/**
 * 副本根默认值：与数据目录**平级**（同一父目录）。
 * dataDir=`<data-dir>` → 其父目录 → `<parent>/JiushililuTeamWorkspaces`，正是计划书钉死的默认值；
 * 同时它在任何位置都天然落在 dataDir 之外，不会触发存储隔离铁闸。
 */
export function resolveTeamWorkspaceRoot(dataDir: string, override?: string | null): string {
  if (override !== null && override !== undefined && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  const base = path.resolve(dataDir);
  return path.join(path.dirname(base), TEAM_WORKSPACE_ROOT_DIR_NAME);
}

function tail(text: string, max = 400): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `…${trimmed.slice(trimmed.length - max)}`;
}

/**
 * git 可用性探测（团队副本与会话 Worktree 共用一份口径）。
 *
 * 为什么抽出来：两处都要回答同一个问题「这台机器有没有 git」，两套判定必然漂移——
 * 一处说可用、另一处说不可用，用户会看到自相矛盾的现象。
 */
async function probeGitAvailability(git: GitRunner, cwd: string): Promise<GitAvailability> {
  const result = await git.run(['--version'], cwd);
  if (!result.ok) {
    return {
      available: false,
      version: null,
      reason: t('errors.teamWorkspace.gitUnavailableDetail', { detail: tail(result.stderr, 200) }),
    };
  }
  const match = /git version ([^\s]+)/.exec(result.stdout);
  return {
    available: true,
    version: match?.[1] ?? result.stdout.trim(),
    reason: null,
  };
}

/** 分支/目录名安全化：只留字母数字中文与 `._-`，其余替换成 `-`，防止 `a/b`、`..` 这类名字冲出根目录。 */
function toSafeSegment(raw: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/[\s]+/g, '-')
    .replace(/[^A-Za-z0-9\u4e00-\u9fa5._-]/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned.slice(0, 60);
}

export class TeamWorkspaceManager {
  private readonly dataDir: string;
  private readonly dbPath: string | null;
  private readonly rootDir: string;
  private readonly git: GitRunner;
  private readonly npm: NpmRunner;
  private readonly platform: NodeJS.Platform;
  /** 绝不可删的工作区（协调会话工作区/主副本）：release 的直接判据，见 registerProtectedWorkspace。 */
  private readonly registeredWorkspaces = new Set<string>();
  private gitAvailability: GitAvailability | null = null;

  constructor(options: TeamWorkspaceOptions) {
    if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw validationError(t('errors.teamWorkspace.teamDataDirRequired'));
    }
    this.dataDir = path.resolve(options.dataDir);
    this.dbPath = options.dbPath ? path.resolve(options.dbPath) : null;
    this.rootDir = resolveTeamWorkspaceRoot(this.dataDir, options.rootDir ?? null);
    this.git = options.git ?? systemGitRunner;
    this.npm = options.npm ?? systemNpmRunner;
    this.platform = options.platform ?? process.platform;
    // 配置期就把「根落在数据目录里」判死：它会让每个成员的入册都被存储隔离闸拒掉，
    // 等到第一个成员创建失败才发现，代价是半残团队 + 一堆看不懂的错误。
    assertStorageWorkspaceSeparation(this.dataDir, this.dbPath ?? path.join(this.dataDir, 'unused.db'), [
      this.rootDir,
    ]);
  }

  get workspaceRoot(): string {
    return this.rootDir;
  }

  /** 成员副本目录：`<root>/<teamId>/<memberName>/`。 */
  memberDir(teamId: string, memberName: string): string {
    const teamSegment = toSafeSegment(teamId);
    const memberSegment = toSafeSegment(memberName);
    if (!teamSegment || !memberSegment) {
      throw validationError(t('errors.teamWorkspace.unsafeMemberName', { member: memberName }));
    }
    const target = path.join(this.rootDir, teamSegment, memberSegment);
    // 双保险：安全化之后再断言一次「确实在根之内」，防将来改正则时留洞。
    if (!isPathSameOrInside(target, this.rootDir)) {
      throw validationError(t('errors.teamWorkspace.copyOutsideRoot', { path: target }));
    }
    return target;
  }

  /**
   * git 探测（结果缓存）：版本拿不到就判不可用，并把原因留成给人看的话。
   *
   * 为什么是 async：探测本身要 spawn 一个进程，主进程不能为了「git 在不在」卡住一帧。
   */
  async checkGit(): Promise<GitAvailability> {
    if (this.gitAvailability) return this.gitAvailability;
    this.gitAvailability = await probeGitAvailability(this.git, this.dataDir);
    return this.gitAvailability;
  }

  /** 目录是否是 git 仓库的工作树（`rev-parse --is-inside-work-tree` 输出 true）。 */
  async isGitRepo(dir: string): Promise<boolean> {
    if (!fs.existsSync(dir)) return false;
    const result = await this.runGit(['rev-parse', '--is-inside-work-tree'], dir);
    return result.ok && result.stdout.trim() === 'true';
  }

  /**
   * 建副本。任何 git 层失败都**降级 inherit 并带回原因**，不抛错：
   * 团队成员创建不该因为「这台机器没装 git」整队瘫痪，但也绝不能装作隔离成功。
   *
   * **全链路 async**（review P1）：git / npm 都是子进程，同步等它们会阻塞 Electron 主进程——
   * `npm install` 分钟级，同步跑就是「界面整段无响应」。这里只有 `fs.mkdirSync` 仍是同步的，
   * 它只建一两层空目录（毫秒级），不会造成可感知卡顿。
   */
  async provision(input: TeamWorkspaceProvisionInput): Promise<TeamWorkspaceProvisionResult> {
    const requestedMode = input.requestedMode;
    const inheritResult = (notice: string): TeamWorkspaceProvisionResult => ({
      mode: 'inherit',
      requestedMode,
      workspacePath: path.resolve(input.coordinatorWorkspaceRoot),
      degraded: requestedMode !== 'inherit',
      notice,
      branch: null,
    });

    if (requestedMode === 'inherit') {
      return {
        mode: 'inherit',
        requestedMode,
        workspacePath: path.resolve(input.coordinatorWorkspaceRoot),
        degraded: false,
        notice: null,
        branch: null,
      };
    }

    const availability = await this.checkGit();
    if (!availability.available) {
      return inheritResult(
        t('errors.teamWorkspace.fallbackNoGit', { reason: availability.reason ?? t('errors.teamWorkspace.gitUnavailable'), mode: requestedMode }),
      );
    }
    const source = path.resolve(input.coordinatorWorkspaceRoot);
    if (!(await this.isGitRepo(source))) {
      return inheritResult(
        t('errors.teamWorkspace.fallbackNotRepository', { path: source, mode: requestedMode }),
      );
    }

    const target = this.memberDir(input.teamId, input.memberName);
    const branch = this.memberBranch(input.teamId, input.memberName);
    if (!isPathSameOrInside(target, this.rootDir) || this.isOtherExistingWorkspace(target)) {
      return inheritResult(t('errors.teamWorkspace.fallbackDirectory', { path: target }));
    }
    if (this.platform === 'win32' && target.length > SAFE_WORKSPACE_PATH_MAX) {
      // 空壳副本比没有副本更坑：用户以为隔离了，实际工作树是空的。动手前就拒绝。
      return inheritResult(
        t('errors.teamWorkspace.fallbackPathLength', { length: target.length, limit: SAFE_WORKSPACE_PATH_MAX }),
      );
    }

    const copyLabel = requestedMode === 'share' ? t('errors.teamWorkspace.sharedCopy') : t('errors.teamWorkspace.branchCopy');
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const created =
        requestedMode === 'share'
          ? await this.createWorktree(source, target, branch)
          : await this.createClone(source, target, branch);
      if (!created.ok) {
        this.removeTree(target);
        return inheritResult(
          t('errors.teamWorkspace.fallbackCreateFailed', { mode: requestedMode, detail: tail(created.message, 300) }),
        );
      }
      // 副本内的后续命令（用户/成员自己跑 git）同样需要长路径支持。
      await this.runGit(['config', 'core.longpaths', 'true'], target);
      // U4：副本必须自带提交身份，否则成员 `git commit` 必然 Author identity unknown。
      const identity = await this.configureMemberIdentity(target, input);

      // 两段 notice 一律拼接（review P2-b）：装依赖时若不提副本路径，用户排查时找不着东西。
      const location = t('errors.teamWorkspace.copyCreated', { member: input.memberName, mode: copyLabel, path: target });
      let notice = location;
      if (input.installDependencies === true) {
        const installed = await this.npm.install(target);
        notice = installed.ok
          ? t('errors.teamWorkspace.dependenciesInstalled', { location })
          : t('errors.teamWorkspace.dependencyInstallFailed', { location, detail: tail(installed.stderr, 200) });
      } else {
        notice =
          `${location}` +
          t('errors.teamWorkspace.dependencyReminder');
      }
      // 身份提示一律拼进 notice：share 是「限制说明」，branch 失败是「配置失败」，
      // 两者都必须让用户看见 —— 不能让用户以为「能提交」而实际不能（U4 的坑不能换个地方重演）。
      if (identity.message) {
        notice = `${notice}${identity.message}`;
      }

      return {
        mode: requestedMode,
        requestedMode,
        workspacePath: target,
        degraded: false,
        notice,
        branch,
      };
    } catch (err) {
      this.removeTree(target);
      return inheritResult(
        t('errors.teamWorkspace.fallbackUnexpected', { mode: requestedMode, detail: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  /**
   * 释放（kill 时调用）：只删应用自生成目录。
   *
   * 三道校验缺一不可：①必须在副本根之内且不是根本身；②过存储隔离断言（绝不碰数据目录）；
   * ③过受保护路径复核（~/.ssh、凭证目录、.env 等一律拒）。任何一道不过都返回 null 并保持磁盘原样——
   * 「删不掉」是安全侧失败，「误删」是不可逆事故。
   *
   * **async**：`git worktree remove` 是子进程，同步跑会卡住主进程（同 provision 的理由）。
   *
   * 想同步调用（`TeamService.releaseWorkspace` 钩子是同步签名）请用 `releaseSync`。
   */
  async release(input: TeamWorkspaceReleaseInput): Promise<string | null> {
    const target = this.resolveReleaseTarget(input);
    if (!target) return null;
    await this.performRelease(target);
    return target;
  }

  /**
   * 同步版释放：**同步做完全部校验 + 未提交改动预检**，通过后才把删除拍成后台任务。
   *
   * 为什么必须这么分：`TeamServiceOptions.releaseWorkspace` 是同步签名（killMember 在事务性流程里调它，
   * 不能 await），而真正的删除要跑 `git worktree remove`。这里的取舍是：
   * - 校验（根内 / 隔离 / 受保护 / 已登记）**同步做完**，不安全就立刻 null，绝不后台误删；
   * - **未提交改动预检**（有界只读 git status）：有活就拒删并返回 null，让 kill 的系统行
   *   如实说「副本保留」而不是「已清理」——这是 P1「静默丢活」的正面拦截；
   * - 删除放后台（`void this.performRelease(...)`），并 catch 掉失败——删不掉只是残留，
   *   状态已经是 killed，不该让 kill 整体失败。
   *
   * 代价如实记录：若后台删除失败（文件被占用等），调用方拿到的路径已「报过已清理」。
   * 那种残留本来也只能留给用户手动清；需要准确结果的调用方请用 async 的 `release()`。
   */
  releaseSync(input: TeamWorkspaceReleaseInput): string | null {
    const target = this.resolveReleaseTarget(input);
    if (!target) return null;
    // 防丢活（P1 裁决 3）：有未提交改动就不删。判据在删之前，不是删之后才发现。
    const precheck = this.precheckUncommitted(target);
    if (precheck.dirty) return null;
    void this.performRelease(target).catch(() => {
      // 删除失败不抛给 kill：见方法注释的取舍说明。
    });
    return target;
  }

  /**
   * 同步预检「该副本是否有未提交的活」（供同步 kill 钩子用）。
   *
   * fail-closed：探测失败/超时一律按「有活」处理 —— 举证责任在删除方，
   * 「我没能确认它是干净的」不等于「它是干净的」。
   * 非 git 目录（branch 副本被手工破坏等）也按有活处理，交人看。
   */
  precheckUncommitted(workspacePath: string): TeamWorkspacePrecheck {
    const target = path.resolve(workspacePath);
    if (!fs.existsSync(target)) {
      return { dirty: false, dirtyCount: 0, warning: null };
    }
    let stdout: string;
    try {
      stdout = execFileSync('git', ['-c', 'core.longpaths=true', 'status', '--porcelain'], {
        cwd: target,
        encoding: 'utf8',
        timeout: DIRTY_PROBE_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 4 * 1024 * 1024,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        dirty: true,
        dirtyCount: 0,
        warning:
          t('errors.teamWorkspace.cleanupUnknownDirty', { detail: tail(detail, 160), path: target }),
      };
    }
    const lines = stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0) {
      return { dirty: false, dirtyCount: 0, warning: null };
    }
    return {
      dirty: true,
      dirtyCount: lines.length,
      warning:
        t('errors.teamWorkspace.cleanupPreview', { count: lines.length, files: lines.slice(0, 5).join(t('errors.teamWorkspace.fileSeparator')), path: target }),
    };
  }

  /** 释放前的全部同步校验：返回 null = 不该删（并保持磁盘原样）。 */
  private resolveReleaseTarget(input: TeamWorkspaceReleaseInput): string | null {
    if (input.workspaceMode === 'inherit') return null;
    const rawTarget = input.workspacePath?.trim();
    if (!rawTarget) return null;
    const target = path.resolve(rawTarget);
    const realRoot = resolveCanonicalPath(this.rootDir);
    const realTarget = resolveCanonicalPath(target);
    if (realTarget === realRoot || !isPathSameOrInside(realTarget, realRoot)) {
      return null;
    }
    try {
      assertStorageWorkspaceSeparation(
        this.dataDir,
        this.dbPath ?? path.join(this.dataDir, 'unused.db'),
        [target],
      );
    } catch {
      return null;
    }
    const classification = classifyProtectedPath(realTarget, {
      storageDir: this.dataDir,
      ...(this.dbPath ? { dbPath: this.dbPath } : {}),
    });
    if (classification.isProtected) {
      return null;
    }
    if (!fs.existsSync(target)) return null;
    // 显式护栏（review P2-a）：副本路径绝不能等于某个在册成员的协调工作区。
    // 当前靠 workspaceMode==='inherit' 提前返回兜住，但那是**隐含前提**；写成代码，
    // 将来有人手工把 mode 改成 share 而路径填主副本时，这里会挡住误删。
    if (this.registeredWorkspaces.has(realTarget)) {
      return null;
    }
    return target;
  }

  /** 真正执行删除（已通过 resolveReleaseTarget 的全部校验）。 */
  private async performRelease(target: string): Promise<void> {
    const realRoot = resolveCanonicalPath(this.rootDir);
    // share 的工作树在主仓里有登记：先让 git 自己注销（它会删目录并清理元数据），
    // 失败再退化成直接删目录 + prune 兜底，避免主仓留下永远 prunable 的僵尸条目。
    const mainRepo = this.readWorktreeOwner(target);
    if (mainRepo) {
      const removed = await this.runGit(['worktree', 'remove', '--force', target], mainRepo);
      if (!removed.ok) {
        this.removeTree(target);
        await this.runGit(['worktree', 'prune'], mainRepo);
      }
    } else {
      this.removeTree(target);
    }

    // 团队目录空了就顺手收掉，免得长期留下 `<root>/<teamId>/` 空壳。
    const teamDir = path.dirname(target);
    if (isPathSameOrInside(teamDir, this.rootDir) && resolveCanonicalPath(teamDir) !== realRoot) {
      try {
        if (fs.readdirSync(teamDir).length === 0) fs.rmdirSync(teamDir);
      } catch {
        // 目录非空/被占用都无所谓，留给人看
      }
    }
  }

  /**
   * 登记「绝不可删」的工作区（协调会话工作区 / 主副本）。
   *
   * 宿主装配时把协调工作区登记进来，`release` 就有了一道直接判据，
   * 不再依赖「降级成员的 mode 一定是 inherit」这个隐含前提。
   */
  registerProtectedWorkspace(workspacePath: string): void {
    const trimmed = workspacePath?.trim();
    if (!trimmed) return;
    this.registeredWorkspaces.add(resolveCanonicalPath(trimmed));
  }

  /**
   * 合并成员分支回主副本：本地 merge，永不 push。
   *
   * 拒绝的情形（都如实带回人话，不尝试强合）：
   * - 成员是 inherit 模式（没有独立分支）；
   * - **成员副本还有未提交改动**（P1 修复：这是默认路径——brief 不要求成员提交，
   *   以前 git 会报「Already up to date.」exit 0，我们把 no-op 当成功报 merged:true，
   *   随后 kill 清副本 → 改动永久蒸发。宁可不合，也不能谎报成功）；
   * - **成员分支没有新提交**（`merge-base --is-ancestor` 为真）：明确区别于「合并成功」；
   * - 主副本工作区有未提交改动（git 自己也会拒，但先判能给出更清楚的提示）；
   * - 合并冲突：拿到冲突文件清单后 `git merge --abort` 还原，主副本保持合并前状态。
   *
   * 「成功」的唯一判据是 **HEAD 真的前进了**（不是 git 退出码 0）：
   * 见下方合并前后的 `rev-parse HEAD` 比对，no-op 一律报 false。
   */
  mergeBranch(input: TeamWorkspaceMergeInput): Promise<TeamWorkspaceMergeResult> {
    return this.mergeBranchInternal(input);
  }

  private async mergeBranchInternal(input: TeamWorkspaceMergeInput): Promise<TeamWorkspaceMergeResult> {
    const mode = input.workspaceMode;
    if (mode === 'inherit') {
      return {
        merged: false,
        message: t('errors.teamWorkspace.mergeShared'),
      };
    }
    const main = path.resolve(input.mainWorkspaceRoot);
    const member = path.resolve(input.memberWorkspacePath);
    if (!(await this.isGitRepo(main)) || !(await this.isGitRepo(member))) {
      return { merged: false, message: t('errors.teamWorkspace.mergeRepository') };
    }

    // ① 成员副本必须先干净：未提交的改动不在任何提交里，合并过来的是空，而 kill 会连目录一起清掉。
    const memberState = await this.inspectDirty(member);
    if (!memberState.ok) {
      return {
        merged: false,
        message: t('errors.teamWorkspace.memberStatusFailed', { detail: memberState.detail ?? t('errors.teamWorkspace.unknownReason') }),
      };
    }
    if (memberState.changedCount > 0) {
      const preview = memberState.files.slice(0, 5).join(t('errors.teamWorkspace.fileSeparator'));
      return {
        merged: false,
        message:
          t('errors.teamWorkspace.memberDirty', { member: input.memberName, count: memberState.changedCount, files: preview }),
      };
    }

    // ② 主副本必须干净（git 自己也会拒，但先判能给出更清楚的提示）。
    const dirty = await this.runGit(['status', '--porcelain'], main);
    if (!dirty.ok) {
      return {
        merged: false,
        message: t('errors.teamWorkspace.mainStatusFailed', { detail: tail(dirty.stderr, 200) }),
      };
    }
    if (dirty.stdout.trim().length > 0) {
      const files = dirty.stdout
        .trim()
        .split(/\r?\n/)
        .slice(0, 5)
        .map((line) => line.trim())
        .join(t('errors.teamWorkspace.fileSeparator'));
      return {
        merged: false,
        message: t('errors.teamWorkspace.mainDirty', { files: files }),
      };
    }

    const head = await this.runGit(['rev-parse', '--abbrev-ref', 'HEAD'], member);
    const branch = head.ok ? head.stdout.trim() : '';
    if (!head.ok || !branch || branch === 'HEAD') {
      return {
        merged: false,
        message: t('errors.teamWorkspace.memberDetached'),
      };
    }

    // share：同仓工作树，分支提交已经在主仓对象库里，直接按分支名合；
    // branch：独立克隆，提交只在成员仓里，必须先 fetch 进来（本地文件传输，不联网）。
    let mergeRef = branch;
    if (mode === 'branch') {
      const fetched = await this.runGit(['fetch', member, branch], main);
      if (!fetched.ok) {
        return {
          merged: false,
          message: t('errors.teamWorkspace.fetchFailed', { detail: tail(fetched.stderr, 200) }),
        };
      }
      mergeRef = 'FETCH_HEAD';
    }

    // ③ 没有新提交就不叫合并：git 这时会打印「Already up to date.」并 exit 0，
    // 把退出码当成功是这条 P1 的根源。先判祖先关系，明确告诉用户「无事可合」。
    //
    // 已知竞态（登记，不修 —— 方向保守即安全）：branch 模式下 mergeRef 是 FETCH_HEAD，
    // 若此刻另有进程改写了主仓的 FETCH_HEAD，祖先判据可能对着别的引用求值。
    // 后果只会是「误判为无新提交 → 报 false 不合并」（保守，不丢活），
    // 绝不会变成「误判为有新提交 → 谎报成功」；且第 ④ 道 HEAD 前进判据仍在后面兜底。
    const ancestor = await this.runGit(['merge-base', '--is-ancestor', mergeRef, 'HEAD'], main);
    if (ancestor.ok) {
      return {
        merged: false,
        message: t('errors.teamWorkspace.mergeCurrent', { member: input.memberName, branch: branch }),
      };
    }

    // ④ 成功的唯一判据：HEAD 真的前进。
    const beforeHead = await this.runGit(['rev-parse', 'HEAD'], main);
    if (!beforeHead.ok) {
      return {
        merged: false,
        message: t('errors.teamWorkspace.mainHeadFailed', { detail: tail(beforeHead.stderr, 200) }),
      };
    }

    /**
     * ⑤ 合并者身份：`merge --no-ff` 要在**主仓**造一条合并提交，主仓没身份时 git 直接报
     * `Committer identity unknown`（实测），成员的活就永远合不回来 —— 只兜成员副本那一半不够。
     *
     * 有身份 → 什么都不做，合并提交署用户的名（合并是用户的动作）。
     * 没身份 → 用占位身份走**这一次命令的环境变量**，绝不写主仓/全局 config，并在结论里说明。
     */
    const committer = await this.resolveMergeCommitter(main, input);

    const merged = await this.runGit(
      ['merge', '--no-ff', '--no-edit', mergeRef, '-m', `合并团队成员「${input.memberName}」的分支 ${branch}`],
      main,
      committer.env,
    );

    if (merged.ok) {
      const afterHead = await this.runGit(['rev-parse', 'HEAD'], main);
      const advanced =
        afterHead.ok && afterHead.stdout.trim() !== '' && afterHead.stdout.trim() !== beforeHead.stdout.trim();
      if (!advanced) {
        // 兜底：git 说成功但 HEAD 没动 —— 不能报 merged:true（这正是静默丢活的样子）。
        return {
          merged: false,
          message:
            t('errors.teamWorkspace.mergeNoNewCommits', { member: input.memberName, branch }),
        };
      }
      return {
        merged: true,
        message: t('errors.teamWorkspace.mergeDone', { member: input.memberName, branch, notice: committer.notice }),
      };
    }

    const conflicted = await this.runGit(['diff', '--name-only', '--diff-filter=U'], main);
    const conflictedFiles = conflicted.ok
      ? conflicted.stdout
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .slice(0, 10)
      : [];
    // 中止合并：主副本必须回到合并前的干净状态，冲突交人处理，不能留半合现场。
    await this.runGit(['merge', '--abort'], main);
    if (conflictedFiles.length > 0) {
      return {
        merged: false,
        message: t('errors.teamWorkspace.mergeConflict', { files: conflictedFiles.join(t('errors.teamWorkspace.fileSeparator')) }),
      };
    }
    return {
      merged: false,
      message: t('errors.teamWorkspace.mergeFailed', { detail: tail(merged.stderr || merged.stdout, 300) }),
    };
  }

  // ---------------------------------------------------------------- 内部

  /**
   * 盘点副本的未提交改动（kill 防丢活 / 合并前置判据共用）。
   *
   * 为什么单列：`status --porcelain` 的输出既是「有没有活要丢」的判据，也是确认弹窗要点名的清单。
   * 两处调用若各拼一次，文案与判据会漂移（一处说 3 个文件、另一处说 2 个）。
   *
   * **目录不存在按「干净」返回，这不是安全缺口**（verifier P2-b）：
   * 目录都没了，就没有活可丢；而「路径是否合法/该不该删」由上游负责——
   * `mergeBranchInternal` 先过 `isGitRepo(member)`（不是 git 仓直接拒），
   * `resolveReleaseTarget` 先过 `fs.existsSync` + 三道安全校验（不存在直接返回 null）。
   * 本方法只回答「有没有未提交的改动」这一个问题，不承担路径合法性判断。
   */
  async inspectDirty(workspacePath: string): Promise<TeamWorkspaceDirtyReport> {
    const dir = path.resolve(workspacePath);
    if (!fs.existsSync(dir)) {
      return { ok: true, changedCount: 0, files: [] };
    }
    const status = await this.runGit(['status', '--porcelain'], dir);
    if (!status.ok) {
      return {
        ok: false,
        changedCount: 0,
        files: [],
        detail: tail(status.stderr, 200),
      };
    }
    const lines = status.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return { ok: true, changedCount: lines.length, files: lines.slice(0, 10) };
  }

  /**
   * kill 清理前的防丢活版本（P1 裁决 3）：有未提交改动就**不删**，返回需要确认的信号。
   *
   * 与 `release` / `releaseSync` 的区别只在「有活要不要拦」：
   * - `release*` 是无条件清理（调用方已确认过，例如 disband 或不关心残留）；
   * - `releaseGuarded` 先盘点，有未提交改动就返回 `released: null` + `requiresConfirmation: true`，
   *   把「有 N 处未提交改动，清理后将无法恢复」交给人决定。
   *
   * 为什么 kill 必须走这条：brief 并不要求成员提交，所以「只改不提交」是**默认路径**，
   * 直接删副本等于静默蒸发用户的活。宁可留一份脏副本让人捞，也不能替人做「丢掉」的决定。
   */
  async releaseGuarded(input: TeamWorkspaceReleaseInput): Promise<TeamWorkspaceReleaseOutcome> {
    const target = this.resolveReleaseTarget(input);
    if (!target) {
      return {
        released: null,
        requiresConfirmation: false,
        dirtyCount: 0,
        message: input.workspaceMode === 'inherit' ? t('errors.teamWorkspace.cleanupShared') : t('errors.teamWorkspace.cleanupNoWorktree'),
      };
    }
    const state = await this.inspectDirty(target);
    if (!state.ok) {
      // 读不清状态就不删：删了无法证明「没有活」，这个举证责任在删除方。
      return {
        released: null,
        requiresConfirmation: false,
        dirtyCount: 0,
        message: t('errors.teamWorkspace.cleanupStatusFailed', { detail: state.detail ?? t('errors.teamWorkspace.unknownReason'), path: target }),
      };
    }
    if (state.changedCount > 0) {
      const preview = state.files.slice(0, 5).join(t('errors.teamWorkspace.fileSeparator'));
      return {
        released: null,
        requiresConfirmation: true,
        dirtyCount: state.changedCount,
        message:
          t('errors.teamWorkspace.cleanupDirty', { count: state.changedCount, files: preview }),
      };
    }
    await this.performRelease(target);
    return {
      released: target,
      requiresConfirmation: false,
      dirtyCount: 0,
      message: t('errors.teamWorkspace.cleanupDone', { path: target }),
    };
  }

  private memberBranch(teamId: string, memberName: string): string {
    return `${TEAM_WORKSPACE_BRANCH_PREFIX}-${toSafeSegment(teamId)}/${toSafeSegment(memberName)}`;
  }

  /**
   * 所有 git 调用统一带长路径开关：单条命令与仓库配置双保险。
   * `env` 只作用于这一次调用（合并者身份兜底用），不写任何 config。
   */
  private runGit(args: string[], cwd: string, env?: Record<string, string>): Promise<GitCommandResult> {
    return this.git.run(['-c', 'core.longpaths=true', ...args], cwd, env);
  }

  /**
   * 副本提交身份的**条件兜底**（U4-A，按 #249/#251 改判后的口径）。
   *
   * **两种模式的继承行为不同，实测钉死**（git 2.54.0.windows.1 / Win11）：
   * - share（linked worktree）：config 走 commondir，**主仓 local 与用户 global 的 `user.*` 天然可见**；
   * - branch（`clone --local --no-hardlinks`）：**不复制**主仓 local 的 `user.*`
   *   （克隆 config 只有 core/remote/branch 段），只继承用户 global。
   * 我先前注释里写的「clone 也会带上主仓 local 身份」是错的，据此更正。
   *
   * 因此只要用户 global 配过身份，两种模式都探测得到，**一个字都不该写**；
   * 无条件写入会把用户真实署名改成占位身份（负向改动，#248 判断正确）。
   *
   * **口径**：先探测，`user.name` 与 `user.email` **都有有效值 → 完全不写**，沿用继承；
   * 只有任一缺失（真正的「新装 git 且仓库也没配身份」机器）才兜底写占位身份，并在 notice 如实告知。
   *
   * **探测必须用 `config --get`（不带 `--local`）**（tools-provider #252 提醒）：
   * 带 `--local` 只读副本自己那份 config，读不到 commondir/global 继承来的身份，
   * 会误判「缺失」从而覆盖用户真实署名 —— 正好把 #245 证伪的坑重新踩回去。
   *
   * **写入只在 branch 模式做**（实测边界，三条路都验过）：
   * share 是 linked worktree，`config` 写的是**主仓共享 config**（实测主仓 user.name 被改掉），
   * `--worktree` 要先给主仓开 `extensions.worktreeConfig`（同样改主仓），
   * 复制 admin gitdir 成独立 `.git` 后 `--local` **仍写进主仓 common**。
   * 三条路都碰主仓 → **share 一律不写**，只如实告知限制（铁律：绝不动用户主仓/全局）。
   *
   * 占位邮箱 `<teamId>+<memberName>@team.local` 永不出站（我们从不 push），不伪造用户真实邮箱。
   * 参数经 `execFile` 数组传递、不过 shell，中文/空格/引号无需额外转义。
   */
  private async configureMemberIdentity(
    target: string,
    input: TeamWorkspaceProvisionInput,
  ): Promise<{ ok: boolean; message: string | null }> {
    // 探测继承身份：不带 --local，才能读到 commondir/global 继承来的 user.*
    const existingName = await this.runGit(['config', '--get', 'user.name'], target);
    const existingEmail = await this.runGit(['config', '--get', 'user.email'], target);
    const hasName = existingName.ok && existingName.stdout.trim().length > 0;
    const hasEmail = existingEmail.ok && existingEmail.stdout.trim().length > 0;
    if (hasName && hasEmail) {
      // 已有身份（主仓 local 或用户 global）→ 完全不配，保住用户的真实署名。
      return { ok: true, message: null };
    }

    if (input.requestedMode === 'share') {
      /**
       * 缺身份 + share：不能写（会改主仓）。如实告知并给出可行动替代。
       * 这不是「修好了」，是「把边界说清楚」——宁可让用户知道限制，也不动他的主仓。
       */
      return {
        ok: true,
        message:
          t('errors.teamWorkspace.sharedIdentityMissing'),
      };
    }

    // branch：独立克隆有自己的 config，--local 明确只写这份副本。
    const { name, email } = this.memberIdentity(input);
    const nameResult = await this.runGit(['config', '--local', 'user.name', name], target);
    const emailResult = await this.runGit(['config', '--local', 'user.email', email], target);
    if (nameResult.ok && emailResult.ok) {
      return {
        ok: true,
        message:
          t('errors.teamWorkspace.fallbackIdentitySet', { name }),
      };
    }
    const detail = tail(nameResult.ok ? emailResult.stderr : nameResult.stderr, 200);
    return {
      ok: false,
      message: t('errors.teamWorkspace.fallbackIdentityFailed', { detail }),
    };
  }

  /**
   * 合并者身份（主仓侧）：**有就用，没有才兜底，且永不写 config**。
   *
   * 为什么需要它：`merge --no-ff` 必然在主仓造一条合并提交，主仓缺 `user.*` 时 git 报
   * `Committer identity unknown` 直接失败（实测）。成员副本兜了底、主仓没兜，活照样合不回来。
   *
   * 为什么不写主仓 config：主仓是**用户自己的仓库**，写进去会改掉他后续所有提交的署名。
   * `GIT_AUTHOR_*`/`GIT_COMMITTER_*` 只作用于这一次子进程，优先级高于任何 config，零残留。
   *
   * 占位身份明说「应用代合并」，不冒充用户；邮箱 `@team.local` 永不出站（从不 push）。
   */
  private async resolveMergeCommitter(
    main: string,
    input: TeamWorkspaceMergeInput,
  ): Promise<{ env?: Record<string, string>; notice: string }> {
    const name = await this.runGit(['config', '--get', 'user.name'], main);
    const email = await this.runGit(['config', '--get', 'user.email'], main);
    if (name.ok && name.stdout.trim() && email.ok && email.stdout.trim()) {
      return { notice: '' };
    }
    const author = `${input.memberName} 的合并（九十里路代提交）`;
    const local = `${toSafeSegment(input.teamId) || 'team'}+merge@team.local`;
    return {
      env: {
        GIT_AUTHOR_NAME: author,
        GIT_AUTHOR_EMAIL: local,
        GIT_COMMITTER_NAME: author,
        GIT_COMMITTER_EMAIL: local,
      },
      notice:
        t('errors.teamWorkspace.temporaryMergeIdentity'),
    };
  }

  /** 副本提交身份（作者名 + 本地占位邮箱）。share/branch 共用同一套口径。 */
  private memberIdentity(input: TeamWorkspaceProvisionInput): { name: string; email: string } {
    const name = input.teamTitle ? `${input.memberName}（${input.teamTitle}）` : input.memberName;
    // 邮箱 local part 只保留 git 允许的字符，避免中文/空格进邮箱地址。
    const emailLocal = `${toSafeSegment(input.teamId) || 'team'}+${toSafeSegment(input.memberName) || 'member'}`;
    return { name, email: `${emailLocal}@team.local` };
  }

  /**
   * 成员在该副本里执行 git 命令时应带的身份环境变量（U4 的 share 通路）。
   *
   * 为什么需要它：share 副本不能写 config（会改主仓），身份只能靠 env。
   * `GIT_AUTHOR_*`/`GIT_COMMITTER_*` 的优先级高于 global/local/worktree 任何 config，
   * 实测在「无全局身份 + 主仓 local 身份为空」时仍能提交，且主仓 config 一字不变。
   *
   * 宿主（命令执行链）在成员副本内跑 git 时把这组 env 合并进子进程环境即可；
   * 不合并也不会破坏隔离，只是 commit 会因缺身份失败并如实报错。
   */
  memberIdentityEnv(input: TeamWorkspaceProvisionInput): Record<string, string> {
    const { name, email } = this.memberIdentity(input);
    return {
      GIT_AUTHOR_NAME: name,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: name,
      GIT_COMMITTER_EMAIL: email,
    };
  }

  private async createWorktree(
    source: string,
    target: string,
    branch: string,
  ): Promise<{ ok: boolean; message: string }> {
    // 先 prune：上一次 kill 若只删了目录没注销，主仓里会留下 registered-but-missing 条目，
    // 之后同名路径的 worktree add 一律被拒（报 "already registered"），只能人工 git worktree prune。
    await this.runGit(['worktree', 'prune'], source);
    // 先建分支再挂工作树：分支名确定性可复算，合并时按名找回。
    const created = await this.runGit(['worktree', 'add', '-b', branch, target, 'HEAD'], source);
    if (created.ok) return { ok: true, message: '' };
    if (/already exists/i.test(created.stderr)) {
      // 同名分支是上一次 kill 后保留的（分支留着便于事后取回），直接复用。
      const reused = await this.runGit(['worktree', 'add', target, branch], source);
      return reused.ok ? { ok: true, message: '' } : { ok: false, message: reused.stderr };
    }
    return { ok: false, message: created.stderr };
  }

  private async createClone(
    source: string,
    target: string,
    branch: string,
  ): Promise<{ ok: boolean; message: string }> {
    const cloned = await this.runGit(['clone', '--local', '--no-hardlinks', source, target], source);
    if (!cloned.ok) return { ok: false, message: cloned.stderr };
    const checkedOut = await this.runGit(['checkout', '-b', branch], target);
    if (!checkedOut.ok) {
      // 分支已存在（复用旧克隆时）就切过去，而不是把已建好的克隆废掉。
      const switched = await this.runGit(['checkout', branch], target);
      return switched.ok ? { ok: true, message: '' } : { ok: false, message: switched.stderr };
    }
    return { ok: true, message: '' };
  }

  /** 目标已存在且不是本次要建的空位：不覆盖别人的目录。 */
  private isOtherExistingWorkspace(target: string): boolean {
    if (!fs.existsSync(target)) return false;
    try {
      return fs.readdirSync(target).length > 0;
    } catch {
      return true;
    }
  }

  /** 工作树的 `.git` 是文件（`gitdir: <主仓>/.git/worktrees/<name>`）：据此反推主仓，注销时要用。 */
  private readWorktreeOwner(workspacePath: string): string | null {
    const gitEntry = path.join(workspacePath, '.git');
    let content: string;
    try {
      const stat = fs.statSync(gitEntry);
      if (!stat.isFile()) return null;
      content = fs.readFileSync(gitEntry, 'utf8');
    } catch {
      return null;
    }
    const match = /^gitdir:\s*(.+)$/m.exec(content.trim());
    if (!match) return null;
    const gitDir = path.resolve(workspacePath, match[1]!.trim());
    const marker = `${path.sep}worktrees${path.sep}`;
    const index = gitDir.lastIndexOf(marker);
    if (index <= 0) return null;
    return path.dirname(gitDir.slice(0, index));
  }

  private removeTree(target: string): void {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // 删不掉（文件被占用）不阻断 kill：状态已经是 killed，副本残留由用户手动清理。
    }
  }
}

/** 宿主装配入口（切片 6/7 接线只调这一行）。 */
export function createTeamWorkspaceManager(options: TeamWorkspaceOptions): TeamWorkspaceManager {
  return new TeamWorkspaceManager(options);
}

/**
 * TeamService 的 `releaseWorkspace` 钩子适配：成员行 → manager.release 入参。
 *
 * **为什么是同步返回**：`TeamServiceOptions.releaseWorkspace` 的签名是同步的
 * （`killMember` 在事务性流程里调用它，不能 await）。而真正的删除要跑 `git worktree remove`，
 * 是异步子进程。这里的折中口径是：**先同步拿定「该不该删、删哪里」，再把删除拍成后台任务**，
 * 立刻返回路径让 kill 的系统行能如实写「副本已清理：<path>」。
 *
 * 代价（如实记录）：如果删除在后台失败，系统行已经写过了。因此 release 内部
 * 在删除前会先做完全部校验（根内/隔离/受保护/已登记），失败只可能是文件被占用——
 * 那种情况本来也只能留给用户手动清。想拿准确结果的调用方应直接用 `manager.release()`（async）。
 */
export function releaseWorkspaceForMember(
  manager: TeamWorkspaceManager,
  member: { teamId: string; name: string; workspaceMode: TeamWorkspaceMode; workspacePath: string },
): string | null {
  return manager.releaseSync({
    teamId: member.teamId,
    memberName: member.name,
    workspaceMode: member.workspaceMode,
    workspacePath: member.workspacePath,
  });
}

/**
 * 同上的钩子适配，但**把「为什么没清理」也带出来**（P1 裁决 3 的警示落点）。
 *
 * 为什么需要这个变体：`releaseWorkspaceForMember` 只回路径，拒删时回 null——
 * 调用方（kill 的系统行）就只能写「已永久终止」，用户看不到「副本还在、活没丢」。
 * 这个变体把 `warning` 一并交出，宿主可以直接把它贴进系统行/确认弹窗。
 *
 * 返回 `released=null` + `warning` 非空 = **副本被保留**（有未提交的活，或无法确认干净）。
 * 宿主拿到这种结果时应当：①系统行说明副本保留与原因；②在 kill 确认弹窗里
 * 显示「有 N 处未提交改动，清理后将无法恢复」并让用户选择放弃/保留。
 *
 * **`message` 的措辞刻意用「已发起清理」而不是「已清理」**（verifier P2-a）：
 * 同步钩子返回时后台删除还没落地，说「已清理」就是替一个尚未完成的事实背书。
 * 需要「确认删完了」的调用方请用 async 的 `manager.release()`。
 */
export function releaseWorkspaceForMemberDetailed(
  manager: TeamWorkspaceManager,
  member: { teamId: string; name: string; workspaceMode: TeamWorkspaceMode; workspacePath: string },
): { released: string | null; warning: string | null; uncommittedCount: number; message: string | null } {
  const input = {
    teamId: member.teamId,
    memberName: member.name,
    workspaceMode: member.workspaceMode,
    workspacePath: member.workspacePath,
  };
  const released = manager.releaseSync(input);
  if (released !== null) {
    return {
      released,
      warning: null,
      uncommittedCount: 0,
      message: t('errors.teamWorkspace.cleanupStarted', { path: released }),
    };
  }
  // inherit 成员没有副本，不是「保留」而是「本来就没有」——不该给用户一条无意义的警示。
  if (member.workspaceMode === 'inherit') {
    return { released: null, warning: null, uncommittedCount: 0, message: null };
  }
  const precheck = manager.precheckUncommitted(member.workspacePath);
  return {
    released: null,
    warning: precheck.warning,
    uncommittedCount: precheck.dirtyCount,
    message: precheck.warning,
  };
}

/* -------------------------------------------------------------------------- *
 * 会话独立 Worktree（B3-2）                                                   *
 * -------------------------------------------------------------------------- */

/**
 * 会话 Worktree 根目录名。
 *
 * 与团队副本根（`JiushililuTeamWorkspaces`）刻意分开：两者的生命周期与安全口径不同
 * （团队副本可以降级 inherit，会话 Worktree **一律 fail-closed**），混在一个根里，
 * 排查时根本分不清哪个目录属于哪套语义。
 */
export const SESSION_WORKTREE_ROOT_DIR_NAME = 'JiushililuWorkspaces';

/** 副本目录固定落在 `<root>/sessions/` 下：目录名与分支名解耦，分支里的斜杠不会变成目录层级。 */
export const SESSION_WORKTREE_SESSIONS_DIR_NAME = 'sessions';

/** 会话 id 允许落盘的形状：应用自己生成的 id，不含任何路径分隔符。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * 候选根是否可用：**绝不能落进数据目录、`%APPDATA%` / `%LOCALAPPDATA%` 或任何 L0/L1**。
 *
 * 为什么连 `%LOCALAPPDATA%` 都必须避开：L1 判据里「应用配置目录」是硬命中，
 * 副本一旦落在里面，会话工作区就成了高敏路径——用户批准一次写入要弹四钮，
 * 而这本来是我们自己生成的目录。
 */
function isUsableSessionWorktreeRoot(root: string, baseDataDir: string, policy?: PathPolicyConfig): boolean {
  try {
    // 不得落进数据目录，也不得把数据目录包进来（两种方向都判，父目录重合同样不可接受）。
    if (isPathSameOrInside(root, baseDataDir) || isPathSameOrInside(baseDataDir, root)) {
      return false;
    }
    for (const key of ['APPDATA', 'LOCALAPPDATA'] as const) {
      const envRoot = process.env[key];
      if (envRoot && isPathSameOrInside(root, envRoot)) {
        return false;
      }
    }
    const tier = classifyPathTier(root, root, policy);
    return tier.tier !== 'L0' && tier.tier !== 'L1';
  } catch {
    // 路径形状异常（相对路径、含危险语法）一律视为不可用：宁可回退，不可乱落。
    return false;
  }
}

/**
 * 解析会话 Worktree 根目录。
 *
 * 优先级：① `dirname(baseDataDir)` 下的平级目录（与数据目录同级，天然在数据目录之外）；
 * ② 上述落点落在 `%APPDATA%` / `%LOCALAPPDATA%` 或受保护根内时，回退 `~/JiushililuWorkspaces`；
 * ③ 两个候选都不可用 → **抛错**（fail-closed），绝不在高敏目录里悄悄建副本。
 *
 * @param baseDataDir 应用基础数据目录（`layout.baseDataDir`）。
 * @param policy 可选的真实路径策略；传入时连用户自定义的 vault/高敏/禁止路径一起判。
 */
export function resolveSessionWorktreeRoot(baseDataDir: string, policy?: PathPolicyConfig): string {
  if (typeof baseDataDir !== 'string' || baseDataDir.trim().length === 0) {
    throw validationError(t('errors.teamWorkspace.resolveDataDirRequired'));
  }
  const base = path.resolve(baseDataDir);
  const sibling = path.join(path.dirname(base), SESSION_WORKTREE_ROOT_DIR_NAME);
  if (isUsableSessionWorktreeRoot(sibling, base, policy)) {
    return sibling;
  }
  const home = os.homedir();
  const fallback = home ? path.join(home, SESSION_WORKTREE_ROOT_DIR_NAME) : null;
  if (fallback && isUsableSessionWorktreeRoot(fallback, base, policy)) {
    return fallback;
  }
  throw validationError(
    t('errors.teamWorkspace.noSafeSessionRoot'),
  );
}

/** Worktree 元数据落库端口（`app_state`）；宿主装配时传 `SqliteStorage`。 */
export interface SessionWorktreeStatePort {
  getAppState(key: string): unknown;
  setAppState(key: string, value: unknown): void;
}

export interface SessionWorktreeOptions {
  /** 应用基础数据目录（存储隔离铁闸的 storageDir 口径）。 */
  dataDir: string;
  /** 数据库文件路径（隔离断言的 dbDir 口径）。 */
  dbPath?: string;
  /** 根目录覆盖（测试/高级配置）；缺省走 `resolveSessionWorktreeRoot`。 */
  rootDir?: string | null;
  git?: GitRunner;
  platform?: NodeJS.Platform;
  /** 真实路径策略：建副本前用它判 L0/L1。 */
  pathPolicy?: PathPolicyConfig;
  state: SessionWorktreeStatePort;
  /**
   * 删除副本前先关掉该会话的终端与命令 shell。
   *
   * 为什么必须是**回调**而不是本模块自己关：PTY 宿主与命令 shell 都在宿主别的模块里，
   * 本模块不该反向依赖它们；但顺序是硬契约——Windows 上不先关就删不掉目录，
   * 强删会留下半残的工作树登记。
   */
  closeSessionTerminals?: (sessionId: string) => void | Promise<void>;
  /** 时间源（测试可注入）。 */
  now?: () => string;
}

export interface CreateSessionWorktreeOptions {
  /** 项目目录（git 源仓）；内部会再探测一次真实仓库根。 */
  projectRoot: string;
  /** 目标分支名；原样保留斜杠，交给 `git check-ref-format --branch` 判定。 */
  branch: string;
}

/**
 * 已建好、尚未绑定会话的 Worktree。
 *
 * 为什么分两步（先建副本、再建会话、最后绑定）：会话 id 由存储在插入时生成，
 * 而 `sessions.workspace_root` 写入后不可改（存储层没有改工作区的接口，本包也不许动
 * 冻结的 `sqlite-storage.ts`）。因此副本目录**必须先存在**，会话才能带着它的工作区落地；
 * 绑定只是把会话 id 记进元数据，目录名本身与分支名解耦。
 */
export interface CreatedSessionWorktree {
  path: string;
  branch: string;
  mainRepo: string;
  createdAt: string;
}

export interface SessionWorktreeCleanupOptions {
  sessionId: string;
  /** true = 用户已确认放弃未提交改动；false = 有改动就报错要求确认。 */
  force: boolean;
}

export interface SessionWorktreePurgeResult {
  /** 真正删掉的目录；null = 没删（无元数据 / 有未提交改动被保留）。 */
  removed: string | null;
  /** 副本被保留的原因（有人话可看的落点）。 */
  preservedReason: string | null;
}

export class SessionWorktreeManager {
  private readonly dataDir: string;
  private readonly dbPath: string | null;
  private readonly rootDir: string;
  private readonly git: GitRunner;
  private readonly platform: NodeJS.Platform;
  private readonly pathPolicy: PathPolicyConfig | undefined;
  private readonly state: SessionWorktreeStatePort;
  private readonly closeSessionTerminals: ((sessionId: string) => void | Promise<void>) | undefined;
  private readonly now: () => string;
  private gitAvailability: GitAvailability | null = null;

  constructor(options: SessionWorktreeOptions) {
    if (typeof options.dataDir !== 'string' || options.dataDir.trim().length === 0) {
      throw validationError(t('errors.teamWorkspace.sessionDataDirRequired'));
    }
    this.dataDir = path.resolve(options.dataDir);
    this.dbPath = options.dbPath ? path.resolve(options.dbPath) : null;
    const override = options.rootDir?.trim();
    this.rootDir = override ? path.resolve(override) : resolveSessionWorktreeRoot(this.dataDir, options.pathPolicy);
    this.git = options.git ?? systemGitRunner;
    this.platform = options.platform ?? process.platform;
    this.pathPolicy = options.pathPolicy;
    this.state = options.state;
    this.closeSessionTerminals = options.closeSessionTerminals;
    this.now = options.now ?? (() => new Date().toISOString());
    // 配置期就把「根落在数据目录里」判死：等第一个会话建失败才发现，代价是一个半残会话。
    assertStorageWorkspaceSeparation(this.dataDir, this.dbPath ?? path.join(this.dataDir, 'unused.db'), [
      this.rootDir,
    ]);
  }

  get workspaceRoot(): string {
    return this.rootDir;
  }

  /**
   * 副本目录：`<root>/sessions/<token>`。
   *
   * 目录名**与分支名解耦**：`feat/foo` 里的斜杠不会变成两层目录，
   * 也就没有「分支名把路径带出根」这类越界面。
   *
   * 为什么目录名不是会话 id：会话 id 由存储在插入时生成，而会话的 `workspace_root`
   * 写入后不可改（存储层无改工作区接口，本包不得动冻结的 `sqlite-storage.ts`）。
   * 要让会话真的工作在副本里，副本目录就必须**先于会话存在**——这是硬约束，
   * 目录名因此只能由宿主先分配；会话与副本的对应关系由 `app_state` 元数据绑定。
   */
  allocateDir(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const token = `wt-${crypto.randomUUID().replace(/-/g, '')}`;
      const target = path.join(this.rootDir, SESSION_WORKTREE_SESSIONS_DIR_NAME, token);
      // 双保险：token 之外再断言一次「确实在根之内」，防将来改生成规则时留洞。
      if (!isPathSameOrInside(target, this.rootDir)) {
        throw validationError(t('errors.teamWorkspace.sessionOutsideRoot', { path: target }));
      }
      if (!fs.existsSync(target)) return target;
    }
    throw validationError(t('errors.teamWorkspace.allocateDirectoryFailed'));
  }

  /** 探测目录是不是 git 仓库；是则回真实仓库根（`--show-toplevel`）。 */
  async inspectProjectGit(dir: string): Promise<ProjectGitInfo> {
    const target = path.resolve(dir);
    if (!fs.existsSync(target)) {
      return { isGitRepo: false, rootPath: target };
    }
    const inside = await this.runGit(['rev-parse', '--is-inside-work-tree'], target);
    if (!inside.ok || inside.stdout.trim() !== 'true') {
      return { isGitRepo: false, rootPath: target };
    }
    const top = await this.runGit(['rev-parse', '--show-toplevel'], target);
    const rootPath = top.ok && top.stdout.trim().length > 0 ? path.resolve(top.stdout.trim()) : target;
    return { isGitRepo: true, rootPath };
  }

  readInfo(sessionId: string): SessionWorktreeInfo | null {
    return parseSessionWorktreeInfo(this.state.getAppState(sessionWorktreeStateKey(sessionId)));
  }

  saveInfo(info: SessionWorktreeInfo): void {
    this.state.setAppState(sessionWorktreeStateKey(info.sessionId), info);
  }

  clearInfo(sessionId: string): void {
    // StoragePort 没有 delete：写 null 即视为「没有元数据」（parseSessionWorktreeInfo 对 null 返回 null）。
    this.state.setAppState(sessionWorktreeStateKey(sessionId), null);
  }

  /**
   * 建会话独立 Worktree（**先于会话**）。
   *
   * **fail-closed**：无 git、项目不是 git 仓库、分支名不合法/已存在、路径超长、
   * 落点命中 L0/L1 —— 任何一条都抛错，调用方据此不建会话。
   * 与团队 `provision` 的根本差别就在这里：那条路失败会**静默降级 inherit**，
   * 而会话 Worktree 一旦降级，用户以为在独立副本里干活，实际改的是主仓。
   */
  async create(input: CreateSessionWorktreeOptions): Promise<CreatedSessionWorktree> {
    const availability = await this.checkGit();
    if (!availability.available) {
      throw validationError(
        t('errors.teamWorkspace.sessionNoGit', { reason: availability.reason ?? t('errors.teamWorkspace.gitUnavailable') }),
      );
    }
    const project = await this.inspectProjectGit(input.projectRoot);
    if (!project.isGitRepo) {
      throw validationError(
        t('errors.teamWorkspace.sessionNotRepository', { path: path.resolve(input.projectRoot) }),
      );
    }
    const branch = input.branch.trim();
    await this.assertBranchName(branch);

    const target = this.allocateDir();
    this.assertSafeTarget(target);
    if (this.platform === 'win32' && target.length > SAFE_WORKSPACE_PATH_MAX) {
      // 空壳副本比没有副本更坑：用户以为隔离了，实际工作树是空的。动手前就拒绝。
      throw validationError(
        t('errors.teamWorkspace.sessionPathTooLong', { length: target.length, limit: SAFE_WORKSPACE_PATH_MAX }),
      );
    }

    fs.mkdirSync(path.dirname(target), { recursive: true });
    // 先 prune：上一次清理若只删了目录没注销，主仓里会留下 registered-but-missing 条目，
    // 之后同名路径的 worktree add 一律被拒（报 "already registered"）。
    await this.runGit(['worktree', 'prune'], project.rootPath);
    const created = await this.runGit(['worktree', 'add', '-b', branch, target, 'HEAD'], project.rootPath);
    if (!created.ok) {
      this.removeTree(target);
      await this.runGit(['worktree', 'prune'], project.rootPath);
      throw validationError(
        t('errors.teamWorkspace.sessionCreateFailed', { detail: tail(created.stderr || created.stdout, 300) }),
      );
    }
    /**
     * 建完必须复核「真的切到了目标分支」：git 退出码 0 不等于分支对，
     * 分支名错位会让用户以为在 `feat/foo` 上干活，实际在别的引用上。
     */
    const head = await this.runGit(['rev-parse', '--abbrev-ref', 'HEAD'], target);
    if (!head.ok || head.stdout.trim() !== branch) {
      this.removeTree(target);
      await this.runGit(['worktree', 'prune'], project.rootPath);
      throw validationError(
        t('errors.teamWorkspace.sessionWrongBranch', { branch, actual: head.stdout.trim() || t('errors.teamWorkspace.unknownBranch') }),
      );
    }
    return { path: target, branch, mainRepo: project.rootPath, createdAt: this.now() };
  }

  /** 把已建好的副本绑定到会话并落元数据（会话创建成功后调用）。 */
  bindSession(sessionId: string, created: CreatedSessionWorktree): SessionWorktreeInfo {
    const id = sessionId?.trim() ?? '';
    if (!SESSION_ID_PATTERN.test(id)) {
      throw validationError(t('errors.teamWorkspace.sessionUnsafeId', { id: sessionId }));
    }
    const info: SessionWorktreeInfo = {
      sessionId: id,
      path: created.path,
      branch: created.branch,
      mainRepo: created.mainRepo,
      createdAt: created.createdAt,
      cleanedAt: null,
    };
    this.saveInfo(info);
    return info;
  }

  /**
   * 回滚一个**尚未绑定会话**的副本（会话创建失败时调用）。
   *
   * 与 `cleanup` 的差别：这里没有任何用户活可言（副本刚建、还没人进去过），
   * 因此不盘点未提交改动，直接删；删不掉必须**抛错**——留一个没人认领的副本在磁盘上，
   * 比报错更糟（下次同分支再建会被 git 拒）。
   */
  async discard(created: CreatedSessionWorktree): Promise<void> {
    this.assertSafeTarget(created.path);
    await this.removeWorktree(created.path, created.mainRepo);
  }

  /**
   * 清理副本（会话保留）。
   *
   * 顺序是硬契约：① 关终端与命令 shell → ② 盘点未提交改动 → ③ 有改动且未 force 就**报错**，
   * 一个字节都不删 → ④ `git worktree remove --force` + `prune`。
   * 成功后标记 `cleanedAt`（元数据留着，供顶栏显示「副本已清理」并拦住后续写入）。
   */
  async cleanup(input: SessionWorktreeCleanupOptions): Promise<SessionWorktreeInfo | null> {
    const info = this.readInfo(input.sessionId);
    if (!info) return null;
    if (info.cleanedAt) return info;

    await this.closeTerminals(input.sessionId);
    this.assertSafeTarget(info.path);

    const dirty = await this.inspectDirty(info.path);
    if (!dirty.ok) {
      throw validationError(
        t('errors.teamWorkspace.sessionCleanupUncertain', { detail: dirty.detail ?? t('errors.teamWorkspace.unknownReason'), path: info.path }),
      );
    }
    if (dirty.changedCount > 0 && input.force !== true) {
      const preview = dirty.files.slice(0, 5).join(t('errors.teamWorkspace.fileSeparator'));
      throw validationError(
        t('errors.teamWorkspace.sessionCleanupDirty', { count: dirty.changedCount, files: preview }),
      );
    }

    await this.removeWorktree(info.path, info.mainRepo);
    const cleaned: SessionWorktreeInfo = { ...info, cleanedAt: this.now() };
    this.saveInfo(cleaned);
    return cleaned;
  }

  /**
   * 会话永久删除后的收尾（`onPermanentSessionDeleted`）。
   *
   * 与手动清理的差别只有一条：**有未提交改动时保留副本**。永久删除已经不可逆，
   * 这里再把没提交过的活一起删掉，等于替用户做了「丢掉」的决定；保留目录、
   * 只清元数据，让活还留在磁盘上等人捞。
   */
  async purgeForPermanentDelete(
    sessionId: string,
    snapshot?: SessionWorktreeInfo | null,
  ): Promise<SessionWorktreePurgeResult> {
    const info = snapshot ?? this.readInfo(sessionId);
    if (!info) {
      this.clearInfo(sessionId);
      return { removed: null, preservedReason: null };
    }
    await this.closeTerminals(sessionId);
    this.clearInfo(sessionId);
    if (info.cleanedAt || !fs.existsSync(info.path)) {
      return { removed: null, preservedReason: null };
    }
    try {
      this.assertSafeTarget(info.path);
    } catch (err) {
      return {
        removed: null,
        preservedReason: err instanceof Error ? err.message : String(err),
      };
    }
    const dirty = await this.inspectDirty(info.path);
    if (!dirty.ok || dirty.changedCount > 0) {
      return {
        removed: null,
        preservedReason: dirty.ok
          ? t('errors.teamWorkspace.sessionPreserveDirty', { count: dirty.changedCount, path: info.path })
          : t('errors.teamWorkspace.sessionPreserveUncertain', { detail: dirty.detail ?? t('errors.teamWorkspace.unknownReason'), path: info.path }),
      };
    }
    await this.removeWorktree(info.path, info.mainRepo);
    return { removed: info.path, preservedReason: null };
  }

  // ---------------------------------------------------------------- 内部

  private async checkGit(): Promise<GitAvailability> {
    if (this.gitAvailability) return this.gitAvailability;
    this.gitAvailability = await probeGitAvailability(this.git, this.dataDir);
    return this.gitAvailability;
  }

  /** 所有 git 调用统一带长路径开关；`env` 只作用于这一次调用。 */
  private runGit(args: string[], cwd: string, env?: Record<string, string>): Promise<GitCommandResult> {
    return this.git.run(['-c', 'core.longpaths=true', ...args], cwd, env);
  }

  private async closeTerminals(sessionId: string): Promise<void> {
    if (!this.closeSessionTerminals) return;
    await this.closeSessionTerminals(sessionId);
  }

  /**
   * 分支名合法性：交给 git 自己判（`check-ref-format --branch`）。
   *
   * 为什么不用正则：分支名规则是 git 的口径（`feat/foo` 合法、`feat..bar` 不合法、
   * 结尾 `.lock` 不合法……），自造正则必然和 git 漂移，漂移方向还恰好是「我们放行、git 拒绝」。
   * 前导 `-` 单独先拒：那会被 git 当成选项，而不是分支名。
   */
  private async assertBranchName(branch: string): Promise<void> {
    if (branch.length === 0) {
      throw validationError(t('errors.teamWorkspace.branchEmpty'));
    }
    if (branch.startsWith('-')) {
      throw validationError(t('errors.teamWorkspace.branchLeadingDash', { branch }));
    }
    const checked = await this.runGit(['check-ref-format', '--branch', branch], this.dataDir);
    if (!checked.ok) {
      throw validationError(
        t('errors.teamWorkspace.branchInvalid', { branch, detail: tail(checked.stderr || checked.stdout, 200) }),
      );
    }
  }

  /**
   * 落点硬闸：根之内、不过存储隔离、不是受保护路径、**不是 L0/L1**。
   *
   * `classifyPathTier(target, target, policy)` 第二个参数传 target 自身，
   * 使「工作区外个人文件夹」那类只在工作区外才成立的 L1 判据不误伤我们自己的副本目录；
   * 而 `%APPDATA%` / `%LOCALAPPDATA%` / vault / 凭证目录这些**位置无关**的硬判据照常生效。
   */
  private assertSafeTarget(target: string): void {
    const resolved = path.resolve(target);
    const realRoot = resolveCanonicalPath(this.rootDir);
    const realTarget = resolveCanonicalPath(resolved);
    if (realTarget === realRoot || !isPathSameOrInside(realTarget, realRoot)) {
      throw validationError(t('errors.teamWorkspace.sessionOutsideManagedRoot', { path: resolved }));
    }
    assertStorageWorkspaceSeparation(this.dataDir, this.dbPath ?? path.join(this.dataDir, 'unused.db'), [
      resolved,
    ]);
    const classification = classifyProtectedPath(realTarget, {
      storageDir: this.dataDir,
      ...(this.dbPath ? { dbPath: this.dbPath } : {}),
    });
    if (classification.isProtected) {
      throw validationError(t('errors.teamWorkspace.sessionProtected', { reason: classification.reason ?? t('errors.teamWorkspace.protectedReason'), path: resolved }));
    }
    const tier = classifyPathTier(resolved, resolved, this.pathPolicy);
    if (tier.tier === 'L0' || tier.tier === 'L1') {
      throw validationError(
        t('errors.teamWorkspace.sessionSensitive', { tier: tier.tier === 'L0' ? t('errors.teamWorkspace.blockedTier') : t('errors.teamWorkspace.sensitiveTier'), reason: tier.reason ?? t('errors.teamWorkspace.unknownReason'), path: resolved }),
      );
    }
  }

  /** 盘点副本的未提交改动（与团队副本同一口径：`status --porcelain` 的行数）。 */
  private async inspectDirty(worktreePath: string): Promise<TeamWorkspaceDirtyReport> {
    const dir = path.resolve(worktreePath);
    if (!fs.existsSync(dir)) {
      return { ok: true, changedCount: 0, files: [] };
    }
    const status = await this.runGit(['status', '--porcelain'], dir);
    if (!status.ok) {
      return { ok: false, changedCount: 0, files: [], detail: tail(status.stderr, 200) };
    }
    const lines = status.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return { ok: true, changedCount: lines.length, files: lines.slice(0, 10) };
  }

  /**
   * 真删：先让 git 注销工作树（它会删目录并清理元数据），
   * 失败再退化成直接删目录 + prune 兜底，避免主仓留下永远 prunable 的僵尸条目。
   */
  private async removeWorktree(target: string, mainRepo: string): Promise<void> {
    const removed = await this.runGit(['worktree', 'remove', '--force', target], mainRepo);
    if (!removed.ok) {
      this.removeTree(target);
    }
    await this.runGit(['worktree', 'prune'], mainRepo);
    if (fs.existsSync(target)) {
      throw validationError(
        t('errors.teamWorkspace.sessionRemovalBusy', { path: target }),
      );
    }
  }

  private removeTree(target: string): void {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // 删不掉由调用方的 existsSync 复核兜底：这里不吞成功，也不谎报。
    }
  }
}

/** 宿主装配入口（与 `createTeamWorkspaceManager` 同形）。 */
export function createSessionWorktreeManager(options: SessionWorktreeOptions): SessionWorktreeManager {
  return new SessionWorktreeManager(options);
}