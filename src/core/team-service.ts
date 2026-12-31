import { translate } from '../shared/i18n/index.js';
import type {
  BoardMessage,
  CollaborationCatalog,
  CollaborationModelChoice,
  CollaborationScope,
  CollaborationStartInput,
  CollaborationStartResult,
  CreateSessionInput,
  CreateTeamInput,
  MemberUsage,
  ModelTarget,
  SaveTeamTemplateInput,
  Session,
  Team,
  TeamAddMemberInput,
  TeamChannel,
  TeamEvent,
  TeamKillMemberInput,
  TeamMember,
  TeamMemberRole,
  TeamMemberState,
  TeamMessageKind,
  TeamPostMessageInput,
  TeamReadBoardInput,
  TeamSetMemberModelInput,
  TeamStatus,
  TeamTemplate,
  TeamTemplateMember,
  TeamTimer,
  TeamTimerKind,
  TeamView,
  TeamWorkspaceMode,
  TeamMemberPromoteDraft,
  TeamMemberPromoteResult,
  UsageRecord,
  UsageTotals,
} from '../shared/contracts.js';
import { TEAM_DEFAULT_CHANNEL, TEAM_MESSAGE_TEXT_MAX } from '../shared/contracts.js';
import { resolveOrchestrationWorkMode } from '../shared/contracts/routing.js';
import { aggregateUsageTotals, deduplicateUsageRecords } from '../shared/usage.js';
import type { ClockPort } from './clock.js';
import { systemClock } from './clock.js';
import type { CollaborationLibrary } from './collaboration-library.js';
import { scopeIncludes } from './collaboration-scope.js';
import { isCoreError, notFound, unsupported, localizedValidationError, validationError } from './errors.js';
import type { StoragePort } from './ports.js';
import type { PeerWorkspaceEntry } from './security/path-guard.js';
import { redactSensitiveText } from './security/redactor.js';
import type { TeamTurnHooks } from './session/session-types.js';
import type { CollaborationStartRecord, CreateTeamStorageInput } from './sqlite-storage.js';
import {
  buildTeamMemberContextText,
  nextCronFireAt,
  roleLabel,
  type TeamKillMemberOutcome,
  type TeamModelOption,
  type TeamScheduleTimerInput,
  type TeamToolMemberContext,
  type TeamToolPorts,
} from './tools/team-tools.js';

/**
 * 团队服务（M4 切片 2）：成员生命周期、留言板路由、系统角色与崩溃收敛。
 *
 * 设计边界（为什么这么切）：
 * - 服务只经 `StoragePort` 的子集（`TeamStoragePort`，结构类型）读写，不直接 import SqliteStorage：
 *   存储实现可替换、单测可用内存假实现，也不会让核心层绑死具体数据库。
 *   存储缺 Team API 时如实报「未支持」，不静默返回空数据（空数据比报错更难查）。
 * - 会话运行能力经 `TeamSessionRunner` 端口注入，而不是直接 new SessionService：
 *   避免 session-service ↔ team-service 循环依赖，也让「唤醒一轮」在单测里可用假运行器秒过。
 * - 工具层（team-tools.ts）只经 `TeamToolPorts` 调本服务，工具面与内核面互不 import 具体实现。
 *
 * 本切片的口径（由计划书 rev2 钉死）：
 * - `share` / `branch` 参数接受但一律落 `inherit`，并在留言板留系统行告知「隔离在后续切片启用」；
 *   真正的 git 副本在切片 5。
 * - 叙述者 / 监哨是**系统角色框架**：角色、开关、防抖循环、总览代写齐备；
 *   叙述者成员由建队流程按模板装配（切片 7），没有叙述者成员时不空转。
 * - 监哨默认关。
 */

// ---------------------------------------------------------------- 端口

/** 会话运行端口：由宿主（SessionService）适配，单测用假实现。 */
export interface TeamSessionRunner {
  /** 即时组队新建时，复用会话服务的选模与编排落库。 */
  createSession?(input: CreateSessionInput): Session;
  /**
   * 起**新一轮**（内部走 resume/sendInternal）。
   * 为什么不能用 enqueue：队列在 stop/error 之后会暂停，唤醒一旦依赖队列，
   * 成员就会在「上一次停止」之后永远叫不醒。resume 是每次独立起轮，不受队列状态影响。
   */
  runTurn(input: {
    sessionId: string; text: string; modelId?: string | null; providerId?: string | null;
    internal?: boolean;
    model?: CollaborationModelChoice | null; coordinatorModel?: ModelTarget;
  }): Promise<void>;
  resolveModel?(sessionId: string, choice?: CollaborationModelChoice | null,
    defaults?: { providerId?: string | null; modelId?: string | null }, coordinatorModel?: ModelTarget): ModelTarget | Promise<ModelTarget>;
  /** 插进当前轮（对 working 成员发帖走既有 inject 通道，不打断已在跑的活）。 */
  inject(input: { sessionId: string; text: string; internal?: boolean }): void;
  /** 中止当前轮（kill / stop 用）。 */
  cancel(sessionId: string): void;
  /** 会话此刻是否真的在跑（内存活动态或有效租约）。 */
  isRunning(sessionId: string): boolean;
}

/** 定时器调度端口：默认真 setTimeout（unref），单测用可手动触发的假调度器。 */
export interface TeamSchedulerPort {
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

export const defaultTeamScheduler: TeamSchedulerPort = {
  setTimer(fn, delayMs) {
    const handle = setTimeout(fn, Math.max(0, delayMs));
    // unref：团队定时器不应该成为进程不退出的理由。
    (handle as unknown as { unref?: () => void }).unref?.();
    return handle;
  },
  clearTimer(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/**
 * 服务实际需要的存储能力（SqliteStorage 已全部实现，StoragePort 尚未声明团队方法）。
 * 用结构类型而不是 `as any`：方法签名错会在编译期报出来，而不是运行时才炸。
 */
export interface TeamStoragePort {
  // 会话
  getSession(sessionId: string): Session | null;
  createSession(input: {
    title?: string;
    workspaceRoot: string;
    projectId?: string | null;
    kind?: Session['kind'];
    parentSessionId?: string | null;
    providerId?: string | null;
    modelId?: string | null;
  }): Session;
  setSessionModel(
    sessionId: string,
    input: { providerId: string | null; modelId: string | null },
  ): Session;
  /** 全部会话（含 member）：孤儿巡检要能从全量里认出「没有队的成员会话」。 */
  listAllSessions(): Session[];
  recoverStaleSessionRuns(sessionId: string): boolean;
  getSessionLease(sessionId: string): { expiresAt: string } | null;
  listUsageRecords(sessionId: string): UsageRecord[];
  getAppState?(key: string): unknown;
  setAppState?(key: string, value: unknown): void;

  // 团队
  createTeam(input: { coordinatorSessionId: string; title: string; teamReadonly?: boolean }): Team;
  getTeam(teamId: string): Team | null;
  getTeamByCoordinatorSession(sessionId: string): Team | null;
  listTeams(includeArchived?: boolean): Team[];
  setTeamTitle(teamId: string, title: string): Team;
  setTeamReadonly(teamId: string, readonly: boolean): Team;
  archiveTeam(teamId: string, archived?: boolean): Team;

  // 成员
  createTeamMember(input: {
    teamId: string;
    name: string;
    role: TeamMemberRole;
    sessionId: string;
    modelId?: string | null;
    providerId?: string | null;
    profileId?: string | null;
    duty?: string | null;
    model?: CollaborationModelChoice | null;
    profilePrompt?: string | null;
    enableWrite?: boolean;
    enableMcp?: boolean;
    enableSubagent?: boolean;
    workspaceMode?: TeamWorkspaceMode;
    workspacePath: string;
    spawnedByMemberId?: string | null;
  }): TeamMember;
  getTeamMember(memberId: string): TeamMember | null;
  getTeamMemberByName(teamId: string, name: string): TeamMember | null;
  listTeamMembers(teamId: string): TeamMember[];
  setTeamMemberState(memberId: string, state: TeamMemberState): TeamMember;
  updateTeamMember(
    memberId: string,
    patch: {
      modelId?: string | null;
      providerId?: string | null;
      model?: CollaborationModelChoice | null;
      enableWrite?: boolean;
      enableMcp?: boolean;
      enableSubagent?: boolean;
      workspaceMode?: TeamWorkspaceMode;
      workspacePath?: string;
      /** 升格后回填：让当前席位改为引用新档案。 */
      profileId?: string | null;
    },
  ): TeamMember;

  // 留言板 / 频道 / 总览
  appendTeamMessage(input: {
    teamId: string;
    sender: string;
    text: string;
    mentions?: string[];
    channel?: string;
    kind?: TeamMessageKind;
    dmTo?: string | null;
  }): BoardMessage;
  readTeamMessages(
    teamId: string,
    options?: { since?: number; seqs?: number[]; limit?: number; channel?: string },
  ): BoardMessage[];
  getTeamBoardHeadSeq(teamId: string): number;
  createTeamChannel(input: {
    teamId: string;
    name: string;
    members?: string[];
    createdBy: string;
  }): TeamChannel;
  listTeamChannels(teamId: string): TeamChannel[];
  saveTeamView(input: {
    teamId: string;
    viewJson?: string | null;
    viewHtml?: string | null;
    prefsMd?: string | null;
    asOfSeq?: number;
  }): TeamView;
  getTeamView(teamId: string): TeamView | null;

  // 定时器
  createTeamTimer(input: {
    teamId: string;
    targetMemberId?: string | null;
    kind: TeamTimerKind;
    durationSeconds?: number | null;
    cronExpr?: string | null;
    maxIterations?: number | null;
    isDaemon?: boolean;
    exactTiming?: boolean;
    timerCondition?: string | null;
    nextFireAt: string;
  }): TeamTimer;
  getTeamTimer(timerId: string): TeamTimer | null;
  listTeamTimers(teamId: string): TeamTimer[];
  listDueTeamTimers(nowIso: string): TeamTimer[];
  updateTeamTimer(timerId: string, patch: { nextFireAt?: string | null; firedCount?: number }): TeamTimer;
  deleteTeamTimer(timerId: string): boolean;
  getTeamTemplate?(templateId: string): TeamTemplate | null;
  getTeamMemberProfilePrompt?(memberId: string): string | null;
  getCollaborationStart(id: string): CollaborationStartRecord | null;
  getCollaborationStartForTeam(teamId: string): CollaborationStartRecord | null;
  reserveCollaborationStart(id: string, target: string | CreateSessionInput, intentJson: string): Session;
  createCollaborationTeam(id: string, input: CreateTeamStorageInput): Team;
  setCollaborationStart(id: string, teamId: string | null, status: CollaborationStartRecord['status'], error?: string | null): void;
}

export interface TeamServiceOptions {
  storage: StoragePort;
  collaboration?: CollaborationLibrary;
  clock?: ClockPort;
  /** 会话运行端口；缺省时唤醒类动作如实报「宿主未接入」（不假装成功）。 */
  runner?: TeamSessionRunner;
  scheduler?: TeamSchedulerPort;
  /** 团队事件出口（切片 6 的 TEAM_EVENT IPC 接这里）。失败不影响业务。 */
  onEvent?: (event: TeamEvent) => void;
  /** 叙述者：默认开，静默 silentMs 或积压 backlog 帖才醒一次（防抖压 token）。 */
  narrator?: { enabled?: boolean; silentMs?: number; backlog?: number };
  /** 监哨：默认关。 */
  monitor?: { enabled?: boolean; stuckAfterMs?: number };
  /** 软提醒阈值（只提醒不拦）：同时运行 >maxRunning 或成员总数 >maxMembers。 */
  softLimits?: { maxRunning?: number; maxMembers?: number };
  /**
   * 副本清理钩子（切片 5 实现 git 副本删除）。
   * 返回已释放的路径；null=没有可释放的副本（inherit 成员）。
   */
  releaseWorkspace?: (member: TeamMember) => string | null;
  /**
   * 工作区副本装配端口（切片 5，宿主注入 `src/host/team-workspace.ts` 的 TeamWorkspaceManager）。
   *
   * 为什么是注入而不是 core 直接 import host：core 层要能在无 git、无磁盘的测试里跑，
   * 且方向必须是 host→core（反向依赖会让内核绑死宿主环境）。
   * 缺省不注入 = 请求 share/branch 时一律降级 inherit 并留系统行——**不假装隔离成立**。
   */
  provisionWorkspace?: TeamWorkspaceProvisionPort;
}

/** 副本装配端口的入参/出参（与 host 侧 TeamWorkspaceManager.provision 同构，host 一行箭头函数即可适配）。 */
export interface TeamWorkspaceProvisionPort {
  (input: {
    teamId: string;
    /** 队名（U4-A / #281②）：副本 git 身份兜底时作者名要可归因到「成员名（队名）」。 */
    teamTitle?: string | null;
    memberName: string;
    requestedMode: TeamWorkspaceMode;
    coordinatorWorkspaceRoot: string;
    /** 建完是否顺手装依赖（默认 false：分钟级动作必须由用户显式选择）。 */
    installDependencies?: boolean;
  }): Promise<{
    mode: TeamWorkspaceMode;
    requestedMode: TeamWorkspaceMode;
    workspacePath: string;
    degraded: boolean;
    notice: string | null;
    branch: string | null;
  }>;
}

/** 成员续读游标（睡下时记：醒来从哪读）。落 app_state，重启不丢。 */
interface MemberCursor {
  since: number;
  mentionsOnly: boolean;
}

const CURSOR_KEY_PREFIX = 'team.member.cursor.';
const DEFAULT_NARRATOR_SILENT_MS = 20_000;
const DEFAULT_NARRATOR_BACKLOG = 10;
const DEFAULT_MAX_RUNNING = 8;
const DEFAULT_MAX_MEMBERS = 12;
const MAX_PEER_PINGPONG_HOPS = 6;
/** Node 的 setTimeout 上限约 24.8 天：超过就只用「分段重挂」，不硬算一次。 */
const MAX_TIMEOUT_MS = 2_147_483_647;

// ---------------------------------------------------------------- 留言解析

/** 名字里允许的字符：成员名禁空白/@/#（团队工具层同口径），频道名放宽但不吃空白。 */
const CHANNEL_MENTION_RE = /@#([^\s@#]{1,60})/g;
/**
 * 成员 mention 的名字字符集：**必须把中英文标点排除在外**。
 *
 * 为什么：正文里 `@alice，谢谢！` 这种写法非常常见，若名字把标点吃进来，
 * 解析出的收件人就成了 `alice，谢谢`——谁也匹配不上，等于**静默叫不醒任何人**。
 * 只留「能出现在名字里」的字符，比事后裁尾更可靠（中文里标点后面还可能跟字）。
 */
const MEMBER_MENTION_RE = /@([^\s@#，,。.、：:；;！!？?（）()【】[\]"'「」『』]{1,60})/gu;

/**
 * 从正文里解析 @mention。
 *
 * 三种写法都要认：
 * - `@alice`：点名成员（也可以写 `@alice-1` 点名批量里的某一份）；
 * - `@all`：全队；
 * - `@#review`：寻址频道——这是**路由**提示（这条留言落哪个频道），不是收件人。
 *
 * 返回的 mentions 只放收件人（成员名与 'all'），频道单独返回，避免把频道名当成员唤醒。
 */
export function parseMentions(text: string): { mentions: string[]; channel: string | null } {
  const channelMatches = [...text.matchAll(CHANNEL_MENTION_RE)];
  const channel = channelMatches.length > 0 ? channelMatches[0]![1]!.trim() : null;

  const mentions: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(MEMBER_MENTION_RE)) {
    // `@#频道` 的 `#` 已被上面的正则排除，这里不会重复命中。
    const raw = match[1]!.trim();
    if (!raw) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    mentions.push(raw);
  }
  return { mentions, channel };
}

/** 留言正文里的「@名」是否点名了某成员（含同组展开：@alice 覆盖 alice-1..alice-k）。 */
export function mentionTargetsName(mentions: readonly string[], name: string): boolean {
  for (const mention of mentions) {
    if (mention === name) return true;
    if (mention === 'all') return true;
    // 组寻址：@alice 叫整组 alice-1..alice-k
    if (/^[^-]+-\d+$/.test(name) && name.startsWith(`${mention}-`)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- 服务

export class TeamService implements TeamToolPorts {
  private readonly storage: StoragePort;
  private readonly teamStorage: TeamStoragePort;
  private readonly clock: ClockPort;
  private readonly scheduler: TeamSchedulerPort;
  private readonly onEvent?: (event: TeamEvent) => void;
  private runner: TeamSessionRunner | null;
  private collaboration?: CollaborationLibrary;
  private readonly preparing = new Map<string, { intent: string; promise: Promise<CollaborationStartResult> }>();
  private readonly effectiveModels = new Map<string, ModelTarget>();

  private narratorEnabled: boolean;
  private readonly narratorSilentMs: number;
  private readonly narratorBacklog: number;
  private monitorEnabled: boolean;
  private readonly monitorStuckAfterMs: number;
  private readonly maxRunning: number;
  private readonly maxMembers: number;
  private releaseWorkspaceHook?: (member: TeamMember) => string | null;
  /** 副本装配端口（切片 5）：缺省 null = 请求 share/branch 时降级 inherit 并留系统行。 */
  private provisionWorkspacePort: TeamWorkspaceProvisionPort | null;

  /** 在途唤醒：memberId → 本轮收尾 promise（测试 settle 与 kill 收敛都靠它）。 */
  private readonly inflight = new Map<string, Promise<void>>();
  /** team_wait 的收尾请求：sessionId 级；session-service 在工具步边界消费。 */
  private readonly parkRequests = new Set<string>();

  private readonly narratorTimers = new Map<string, unknown>();
  private readonly narratorRunning = new Set<string>();
  private readonly timerHandles = new Map<string, unknown>();
  private readonly softReminded = new Set<string>();
  private readonly cursors = new Map<string, MemberCursor>();
  /** 无用户/协调员介入的连续成员互 @ 跳数（teamId → hops），超过上限触发防乒乓熔断。 */
  private readonly peerPingPongHops = new Map<string, number>();

  constructor(options: TeamServiceOptions) {
    this.storage = options.storage;
    this.teamStorage = options.storage as unknown as TeamStoragePort;
    this.clock = options.clock ?? systemClock;
    this.scheduler = options.scheduler ?? defaultTeamScheduler;
    this.onEvent = options.onEvent;
    this.runner = options.runner ?? null;
    this.collaboration = options.collaboration;
    this.narratorEnabled = options.narrator?.enabled ?? true;
    this.narratorSilentMs = options.narrator?.silentMs ?? DEFAULT_NARRATOR_SILENT_MS;
    this.narratorBacklog = options.narrator?.backlog ?? DEFAULT_NARRATOR_BACKLOG;
    this.monitorEnabled = options.monitor?.enabled ?? false;
    this.monitorStuckAfterMs = options.monitor?.stuckAfterMs ?? 10 * 60 * 1000;
    this.maxRunning = options.softLimits?.maxRunning ?? DEFAULT_MAX_RUNNING;
    this.maxMembers = options.softLimits?.maxMembers ?? DEFAULT_MAX_MEMBERS;
    this.releaseWorkspaceHook = options.releaseWorkspace;
    this.provisionWorkspacePort = options.provisionWorkspace ?? null;
    this.assertTeamStorage();
  }

  /** 存储缺 Team API 时第一次构造就报错：晚失败会变成「成员建了但没有留言板」这种半残状态。 */
  private assertTeamStorage(): void {
    const required: Array<keyof TeamStoragePort> = [
      'createTeam',
      'listTeamMembers',
      'appendTeamMessage',
      'readTeamMessages',
      'getTeamBoardHeadSeq',
    ];
    for (const key of required) {
      if (typeof (this.teamStorage as unknown as Record<string, unknown>)[key] !== 'function') {
        throw unsupported(
          `团队存储（当前存储实现缺少 ${String(key)}；团队能力需要 v16 数据层）`,
          'team_storage_missing',
        );
      }
    }
  }

  /** 宿主接线：把 SessionService 适配成运行端口（重复挂接以后来的为准，便于热替换与测试）。 */
  attachRunner(runner: TeamSessionRunner | null): void {
    this.runner = runner;
  }

  setWorkspaceCleanupHook(hook: ((member: TeamMember) => string | null) | undefined): void {
    this.releaseWorkspaceHook = hook;
  }

  /**
   * 晚绑定副本装配端口（切片 5 接线点，照 `setWorkspaceCleanupHook` 先例）。
   *
   * 为什么需要晚绑定：`TeamService` 与 `TeamWorkspaceManager` 的构造顺序在宿主里可能倒置
   * （团队服务先建、数据布局后定）。没有这个入口，宿主就得把两条构造挤进同一步。
   */
  setWorkspaceProvisionPort(port: TeamWorkspaceProvisionPort | undefined): void {
    this.provisionWorkspacePort = port ?? null;
  }

  /**
   * 解析成员实际工作区（切片 5）：请求 share/branch 时向宿主要一个真副本，任何失败降级 inherit。
   *
   * 三条铁律：
   * - **永远不抛错**：副本建不出来不该让「拉个成员」整体失败（成员在 inherit 下照样能干活），
   *   但必须把原因说清楚（notice 走系统行），否则用户以为隔离了、其实共用工作区。
   * - **不假装成功**：端口缺失/异常一律落 inherit，不返回一个不存在的路径。
   * - **只在真正建成时才认副本**：返回的 workspacePath 直接进 createSession，存储隔离断言照跑；
   *   副本若落在数据目录里会被存储层拒掉（那是 bug，应当显式失败而不是静默降级）。
   */
  private async resolveWorkspace(
    team: Team,
    coordinator: Session,
    memberName: string,
    requestedMode: TeamWorkspaceMode,
  ): Promise<{
    mode: TeamWorkspaceMode;
    workspacePath: string;
    notice: string | null;
  }> {
    const inherit = {
      mode: 'inherit' as TeamWorkspaceMode,
      workspacePath: coordinator.workspaceRoot,
      notice: null as string | null,
    };
    if (requestedMode === 'inherit') return inherit;

    const degrade = (reason: string) => ({
      mode: 'inherit' as TeamWorkspaceMode,
      workspacePath: coordinator.workspaceRoot,
      notice: `「${memberName}」请求 ${requestedMode} 副本：${reason} 本成员当前共用协调会话工作区（inherit）。`,
    });

    const port = this.provisionWorkspacePort;
    if (!port) {
      return degrade('宿主尚未接入工作区副本能力（未注入 provisionWorkspace）。');
    }
    let result: Awaited<ReturnType<TeamWorkspaceProvisionPort>>;
    try {
      result = await port({
        teamId: team.id,
        // U4-A（#281②）：把队名带给副本装配方——git 身份兜底的作者名要能归因到队。
        teamTitle: team.title,
        memberName,
        requestedMode,
        coordinatorWorkspaceRoot: coordinator.workspaceRoot,
      });
    } catch (err) {
      return degrade(`副本创建异常（${err instanceof Error ? err.message : String(err)}）。`);
    }
    if (result.mode === 'inherit') {
      // 端口自己已经给出人话（没装 git / 非 git 仓 / 路径过长…），原样转达不二次加工。
      return degrade(result.notice ?? '副本未能创建。');
    }
    if (!result.workspacePath || result.workspacePath.trim().length === 0) {
      // 端口报「建成了」却没给路径：这种半残结果必须当失败处理。
      // 空串会一路进 createSession，把会话 workspaceRoot 变成 cwd —— 成员就写到产品自己的目录里了。
      return degrade('副本创建返回了空路径（宿主端口实现异常）。');
    }
    return {
      mode: result.mode,
      workspacePath: result.workspacePath,
      notice: result.notice,
    };
  }

  /**
   * 监哨开关。关掉后 `sweepMonitor` 立即返回 0 告警（不巡检、不发帖）。
   *
   * 为什么不落库而由宿主存 app_state：这是「本机此刻要不要跑」的运行期意图，
   * 与队列暂停同一性质（见 session-service 的 pausedQueues 注释）；重启后由宿主读 app_state 决定
   * 是否重新调它——服务只管生效，不管记忆，避免同一事实两处真源。
   */
  setMonitorEnabled(enabled: boolean): void {
    this.monitorEnabled = enabled;
  }

  /**
   * 叙述者开关（切片 7 界面开关的落点，照 `setMonitorEnabled` 先例）。
   *
   * 关掉后 `notifyBoardActivity` 直接返回：不排防抖计时器、不叫醒叙述者、不代写总览。
   * 语义上这是「关掉叙述者这个职能」，不是「关掉留言板」——留言、唤醒、状态机全部照常。
   * 与监哨同样由宿主把用户的选择落到 app_state，服务不自己存。
   */
  setNarratorEnabled(enabled: boolean): void {
    this.narratorEnabled = enabled;
    if (!enabled) {
      // 已经排上的防抖计时器要清掉：留着它会在 20 秒后把刚关掉的叙述者叫醒一次，
      // 用户会看到「我明明关了它，它还是动了一下」。
      for (const teamId of [...this.narratorTimers.keys()]) {
        this.clearNarratorTimer(teamId);
      }
    }
  }

  /** 当前开关状态（宿主写入 app_state 前可读回真源，避免界面与服务判断不一致）。 */
  getSystemRoleSwitches(): { narrator: boolean; monitor: boolean } {
    return { narrator: this.narratorEnabled, monitor: this.monitorEnabled };
  }

  // -------------------------------------------------------------- 团队

  /**
   * 当前会话是否允许对话直接建队：
   * 仅当会话存在（未软删）、`kind === 'main'` 且当前没有未归档团队时返回 true。
   */
  canCreateTeam(sessionId: string): boolean {
    if (!sessionId || !sessionId.trim()) return false;
    const session = this.storage.getSession(sessionId);
    if (!session || session.deletedAt !== null) return false;
    if (session.kind !== 'main') return false;
    return this.teamStorage.getTeamByCoordinatorSession(sessionId) === null;
  }

  attachCollaboration(library: CollaborationLibrary): void {
    this.collaboration = library;
  }

  hasCollaborationLibrary(): boolean {
    return this.collaboration !== undefined;
  }

  collaborationCatalog(sessionId: string): CollaborationCatalog {
    const session = this.requireCoordinatorSession(sessionId);
    return this.requireCollaboration().catalog({ projectId: session.projectId });
  }

  private requireCollaboration(): CollaborationLibrary {
    if (!this.collaboration) throw unsupported('团队名册（宿主尚未接入协作库）', 'team_library_missing');
    return this.collaboration;
  }

  private requireCoordinatorSession(id: string): Session {
    const session = this.storage.getSession(id);
    if (!session || session.kind !== 'main' || session.deletedAt || session.archivedAt) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamActiveMain'));
    }
    return session;
  }

  private async assemblePlanTeam(
    input: CollaborationStartInput & { sessionId: string }, assertCurrent: () => void,
  ): Promise<void> {
    if (input.selection.mode !== 'auto') {
      const active = this.teamStorage.getTeamByCoordinatorSession(input.sessionId);
      const prior = active && this.teamStorage.getCollaborationStartForTeam(active.id);
      if (active && (prior?.id !== input.requestId || prior.status === 'ready')) {
        this.assertTeamDispatch(active);
        return;
      }
    }

    try {
      const result = await this.collaborationStart(input, assertCurrent);
      if (result.status !== 'ready') throw validationError(result.error ?? '预选团队未能就绪');
    } catch (error) {
      // 只收回这次申请自己创建、且仍未就绪的团队。协调会话及其他团队继续可用。
      const failed = this.teamStorage.getCollaborationStart(input.requestId);
      if (failed?.teamId && failed.status !== 'ready' && failed.sessionId === input.sessionId &&
        failed.intentJson === JSON.stringify(input) && this.teamStorage.getTeam(failed.teamId)?.archivedAt === null) {
        try {
          this.disbandTeam(failed.teamId);
        } catch (cleanupError) {
          const reason = error instanceof Error ? error.message : String(error);
          const cleanup = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw validationError(`${reason}。未能收回未就绪团队：${cleanup}`);
        }
      }
      throw error;
    }
  }

  collaborationStart(input: CollaborationStartInput, assertCurrent?: () => void): Promise<CollaborationStartResult> {
    const intent = JSON.stringify(input);
    const pending = this.preparing.get(input.requestId);
    if (pending) {
      if (pending.intent !== intent) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.intentMismatch'));
      return pending.promise;
    }
    const promise = this.prepareCollaborationStart(input, intent, assertCurrent).finally(() => {
      this.preparing.delete(input.requestId);
    });
    this.preparing.set(input.requestId, { intent, promise });
    return promise;
  }

  private reserveCollaborationSession(input: CollaborationStartInput, intent: string): Session {
    const { requestId, sessionId, createSession } = input;
    const runner = this.runner;
    if (createSession && runner?.createSession) {
      return this.storage.withUncontestedTurnWrite(`collaboration:${requestId}`, null, () => {
        const session = runner.createSession!(createSession);
        this.teamStorage.reserveCollaborationStart(requestId, session.id, intent);
        return session;
      });
    }
    if (createSession?.orchestratorEnabled !== undefined) throw unsupported('组队新会话编排选择');
    return this.teamStorage.reserveCollaborationStart(requestId, sessionId ?? createSession!, intent);
  }

  private async prepareCollaborationStart(
    input: CollaborationStartInput, intent: string, assertCurrent?: () => void,
  ): Promise<CollaborationStartResult> {
    assertCurrent?.();
    const library = this.requireCollaboration();
    if ((!input.sessionId && !input.createSession) || (input.sessionId && input.createSession)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.requiredSession'));
    }
    const selection = input.selection;
    const existing = this.teamStorage.getCollaborationStart(input.requestId);
    const reuseKey = `collaboration-reuse:${input.requestId}`;
    const reuse = this.teamStorage.getAppState?.(reuseKey) as { intent: string; teamId: string } | null | undefined;
    if ((existing && existing.intentJson !== intent) || (reuse && reuse.intent !== intent)) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.intentMismatch'));
    }
    const requestedMode = input.createSession?.workMode ?? 'chat';
    const initialMode = input.createSession?.orchestratorEnabled === true
      ? resolveOrchestrationWorkMode(input.createSession.orchestratorPhase ?? 'plan', requestedMode)
      : requestedMode;
    if (!existing && !reuse && (initialMode === 'plan' ||
      (input.sessionId && this.storage.getSession(input.sessionId)?.workMode === 'plan'))) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.exitPlan'));
    }
    if (!existing && selection.mode === 'auto' && input.sessionId) {
      const active = reuse
        ? this.teamStorage.getTeam(reuse.teamId)
        : this.teamStorage.getTeamByCoordinatorSession(input.sessionId);
      if (reuse && (!active || active.archivedAt !== null || active.coordinatorSessionId !== input.sessionId)) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.restartSetup'));
      }
      if (active) {
        const session = this.requireCoordinatorSession(input.sessionId);
        this.assertTeamDispatch(active);
        if (!reuse) {
          // 启动表每队只能有一条原始装配记录。复用申请单独记住所指的队伍，重试不会另建。
          if (!this.teamStorage.setAppState) throw unsupported('记录复用团队的组队申请');
          this.teamStorage.setAppState(reuseKey, { intent, teamId: active.id });
        }
        return { session, team: active, status: 'ready' };
      }
    }

    let team = existing?.teamId ? this.teamStorage.getTeam(existing.teamId) : null;
    if (existing?.status === 'ready' && team?.archivedAt === null) {
      const session = this.requireCoordinatorSession(existing.sessionId);
      this.assertTeamDispatch(team);
      return { session, team, status: 'ready' };
    }
    if (selection.mode !== 'auto' && !selection.templateId && !selection.members?.length) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.requiredMembers'));
    }
    const session = existing
      ? this.requireCoordinatorSession(existing.sessionId)
      : this.reserveCollaborationSession(input, intent);

    try {
      if (session.workMode === 'plan') throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.exitPlan'));
      if (selection.mode === 'auto' && selection.model && !('preference' in selection.model)) {
        const model = this.runner?.resolveModel?.(session.id, selection.model);
        if (model instanceof Promise) {
          await model;
          if (this.requireCoordinatorSession(session.id).workMode === 'plan') {
            throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.exitPlan'));
          }
        }
        assertCurrent?.();
      }
      const roster = selection.templateId ? library.getTeam(selection.templateId) : null;
      if (selection.templateId && (!roster || roster.archivedAt !== null)) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamUnavailable'));
      }
      if (roster && !scopeIncludes(roster.scope, session.projectId)) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamOutOfScope'));
      }
      const snapshotKey = `collaboration-definition:${input.requestId}`;
      const saved = this.teamStorage.getAppState?.(snapshotKey) as {
        scope?: CollaborationScope; members: TeamTemplateMember[]; readonly?: boolean;
      } | undefined;
      const definition = saved ?? {
        scope: roster?.scope, members: roster?.members ?? selection.members ?? [], readonly: roster?.defaultReadonly,
      };
      const members = definition.members;
      if (new Set(members.map((member) => member.name.trim())).size !== members.length) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.duplicateNames'));
      }
      const targets = members.map((member) => {
        if (member.role === 'coordinator') throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.mainCoordinator'));
        const profile = member.profileId ? library.resolveProfile(member.profileId, session.projectId) : null;
        if (profile?.assetId && roster && !library.profileCovers(profile.assetId, roster.scope ?? { kind: 'global' })) {
          throw validationError(`「${member.name}」的范围不能覆盖整个队伍，请在设置中调整`);
        }
        const defaults = {
          providerId: member.providerId ?? (member.modelId ? null : profile?.providerId),
          modelId: member.modelId ?? profile?.modelId,
        };
        /**
         * 模糊偏好（preference）不在装配循环里解析：它要异步核对 Key 与价格，
         * 而这里是同步 map。原样写进成员行，交给唤醒路径算「当下最便宜」。
         * 精确选择仍当场解析并校验——配错模型应该在建队时就报，而不是等第一次唤醒。
         */
        let chosen: CollaborationModelChoice | null | undefined = selection.model ?? undefined;
        if (selection.model && !('preference' in selection.model) && this.runner?.resolveModel) {
          const resolved = this.runner.resolveModel(session.id, selection.model, defaults, input.coordinatorModel);
          chosen = resolved instanceof Promise ? selection.model : resolved;
        } else if (!selection.model && defaults.modelId && this.runner?.resolveModel) {
          // 校验席位/档案配下来的模型确实在清单里（结果不用，抛错才是目的）。
          this.runner.resolveModel(session.id, undefined, defaults, input.coordinatorModel);
        }
        return { member, defaults, chosen };
      });
      if (team?.archivedAt) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.restartSetup'));
      if (!team) {
        if (this.teamStorage.getTeamByCoordinatorSession(session.id)) {
          throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamAlreadyExists'));
        }
        this.teamStorage.setAppState?.(snapshotKey, definition);
        team = this.teamStorage.createCollaborationTeam(input.requestId, {
          coordinatorSessionId: session.id, title: selection.title, teamReadonly: definition.readonly,
        });
      } else {
        this.teamStorage.setCollaborationStart(input.requestId, team.id, 'preparing');
      }
      this.ensureCoordinatorMember(team);
      for (const { member, defaults, chosen } of targets) {
        assertCurrent?.();
        if (this.teamStorage.getTeamMemberByName(team.id, member.name.trim())) continue;
        await this.addMember({
          ...member, ...defaults, teamId: team.id, brief: '待协调员分配任务', model: chosen,
        }, { autoWake: false, preparing: true });
      }
      assertCurrent?.();
      if (this.requireTeam(team.id).archivedAt) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.setupEnded'));
      const latestSession = this.requireCoordinatorSession(session.id);
      const latestRoster = selection.templateId ? library.getTeam(selection.templateId) : null;
      if (selection.templateId && (!latestRoster || latestRoster.archivedAt ||
        !scopeIncludes(latestRoster.scope, latestSession.projectId))) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.setupScopeChanged'));
      }
      for (const member of members) {
        if (member.profileId) library.resolveProfile(member.profileId, latestSession.projectId);
      }
      this.teamStorage.setCollaborationStart(input.requestId, team.id, 'ready');
      this.postSystem(team.id, `团队「${team.title}」就绪。`);
      return { session, team, status: 'ready' };
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const message = redactSensitiveText(raw, { redactEnvAssignments: true }).text;
      this.teamStorage.setCollaborationStart(input.requestId, team?.id ?? null, 'failed', message);
      return { session, team, status: 'failed', error: message };
    }
  }

  draftTeamRoster(teamId: string): SaveTeamTemplateInput {
    const team = this.requireTeam(teamId);
    const session = this.storage.getSession(team.coordinatorSessionId);
    return {
      name: team.title,
      defaultReadonly: team.teamReadonly,
      scope: session?.projectId ? { kind: 'projects', projectIds: [session.projectId] } : { kind: 'global' },
      members: this.teamStorage.listTeamMembers(team.id)
        .filter((member) => member.role !== 'coordinator' && member.state !== 'killed')
        .map((entry) => ({
          name: entry.name, role: entry.role, profileId: entry.profileId, duty: entry.duty,
          providerId: entry.providerId, modelId: entry.modelId, enableWrite: entry.enableWrite,
          enableMcp: entry.enableMcp, enableSubagent: entry.enableSubagent, workspaceMode: entry.workspaceMode,
          brief: null,
        })),
    };
  }

  saveTeamRoster(input: SaveTeamTemplateInput): TeamTemplate {
    return this.requireCollaboration().saveTeam(input);
  }

  validateTeamRosterScope(members: readonly TeamTemplateMember[], scope: CollaborationScope): void {
    const library = this.requireCollaboration();
    for (const member of members) {
      if (member.profileId && !library.profileCovers(member.profileId, scope)) {
        throw validationError(`「${member.name}」的配置或生效范围不能覆盖这支队伍，请更换成员或调整范围`);
      }
    }
  }

  resolveSessionScope(sessionId: string): CollaborationScope | null {
    const session = this.requireCoordinatorSession(sessionId);
    return session.projectId ? { kind: 'projects', projectIds: [session.projectId] } : null;
  }

  /**
   * 为队内临时席位派生一份「保存为子智能体」草稿。
   *
   * 语义边界（与「保存队伍」不同）：保存队伍只是把这份编制存下来，席位仍是临时帮手；
   * 这里是把**某一个人**沉淀成可单独 @ 的专员，之后它能被编进任意多支队。
   * 所以草稿只从这一个成员派生，不带队伍其他成员。
   */
  buildMemberPromoteDraft(memberId: string): TeamMemberPromoteDraft {
    const member = this.requireMember(memberId);
    if (member.role === 'coordinator') {
      throw validationError('协调员由你的主会话担任，不需要升格为专员');
    }
    if (member.profileId) {
      throw validationError(`「${member.name}」已经在引用专员档案，不需要再升格一次`);
    }
    const library = this.requireCollaboration();
    const session = this.storage.getSession(member.sessionId);
    // 作用域跟随这个成员实际在跑的项目：在哪个项目里干过活就在哪儿沉淀，无项目则全局。
    const project = session?.projectId ? this.storage.getProject(session.projectId) : null;
    const seed = library.matchBuiltinForText(`${member.name} ${member.duty ?? ''}`);
    const name = member.name.endsWith('专员') ? member.name : `${member.name}专员`;
    const description = member.duty?.trim()
      || seed?.description
      || '负责队内同类分工的分析、执行与结果汇总。';
    const systemPrompt = seed?.systemPrompt
      ?? [
        `你是团队中的${name}。`,
        `职责：${description}`,
        '规范：结论必须有源码或运行输出依据，不猜测未核实的行为；改动前先读。',
        '输出：说明做了什么、改了哪些文件、验证结果如何。',
      ].join('\n');
    return {
      memberId: member.id,
      teamId: member.teamId,
      slug: library.suggestProfileSlug(seed?.slug ?? 'team-member'),
      name,
      description,
      systemPrompt,
      scope: project ? 'project' : 'global',
      workspaceRoot: project?.rootPath ?? null,
      enableWrite: member.enableWrite,
      enableMcp: member.enableMcp,
      workspaceMode: member.workspaceMode,
      // 默认「仅 @ 调用」：刚沉淀的专员不擅自在普通对话里被自动派活。
      autoMatch: false,
      tags: seed?.tags?.length ? [...seed.tags] : member.enableWrite ? ['实现'] : ['只读'],
    };
  }

  /** 只读：按成员 id 反查所属团队。宿主做访问检查前需要先知道「这个人属于哪支队」。 */
  findTeamIdByMember(memberId: string): string | null {
    return this.teamStorage.getTeamMember(memberId)?.teamId ?? null;
  }

  /** 落地升格：建档案 + 把当前席位改成引用它（否则下次按名单复用还是找不到人）。 */
  promoteMemberToProfile(draft: TeamMemberPromoteDraft): TeamMemberPromoteResult {
    const member = this.requireMember(draft.memberId);
    // 归属校验放在服务层再做一次：宿主那道是按 memberId 反查的，
    // 但这里不能假设每个调用方都做了，通不过就直接拒。
    if (member.teamId !== draft.teamId) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamMemberMismatch'));
    }
    if (member.profileId) {
      throw validationError(`「${member.name}」已经在引用专员档案，不需要再升格一次`);
    }
    const library = this.requireCollaboration();
    const profile = library.saveProfile({
      slug: draft.slug,
      name: draft.name,
      description: draft.description,
      systemPrompt: draft.systemPrompt,
      scope: draft.scope,
      workspaceRoot: draft.workspaceRoot,
      modelId: member.modelId,
      enableWrite: draft.enableWrite,
      enableMcp: draft.enableMcp,
      workspaceMode: draft.workspaceMode,
      autoMatch: draft.autoMatch,
      tags: draft.tags,
    });
    const assetId = profile.assetId ?? profile.slug;
    const updated = this.teamStorage.updateTeamMember(member.id, { profileId: assetId });
    // 已保存的名单也要跟着改，否则下次按名单复用这个人又变回临时帮手。
    const relinked = library.relinkRosterSeats(member.name, assetId);
    this.emitMember(member.id);
    this.postSystem(
      member.teamId,
      relinked > 0
        ? `成员「${member.name}」已保存为子智能体「${profile.name}」，当前席位与 ${relinked} 份已保存名单都已改为引用它。`
        : `成员「${member.name}」已保存为子智能体「${profile.name}」，当前席位已改为引用它。`,
    );
    return { profile, member: updated };
  }

  assertReadyForSession(sessionId: string): void {
    if (!this.collaboration) return;
    const team = this.teamStorage.getTeamByCoordinatorSession(sessionId);
    if (team) this.assertTeamDispatch(team);
  }

  private assertTeamDispatch(team: Team, member?: TeamMember): CollaborationStartInput['selection'] | null {
    if (team.archivedAt) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamEnded'));
    if (!this.collaboration) return null;
    const session = this.requireCoordinatorSession(team.coordinatorSessionId);
    const start = this.teamStorage.getCollaborationStartForTeam(team.id);
    if (start && start.status !== 'ready') {
      throw validationError(start.error ? `团队尚未就绪：${start.error}` : '团队尚未就绪，请先完成装配');
    }
    const selection = start ? (JSON.parse(start.intentJson) as CollaborationStartInput).selection : null;
    if (start) {
      const id = selection?.templateId;
      const roster = id ? this.collaboration.getTeam(id) : null;
      const saved = this.teamStorage.getAppState?.(`collaboration-definition:${start.id}`) as
        { scope?: CollaborationScope } | undefined;
      if (!scopeIncludes(saved?.scope, session.projectId) || (roster && !scopeIncludes(roster.scope, session.projectId))) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamScopeDispatch'));
      }
    }
    if (member?.profileId) this.collaboration.resolveProfile(member.profileId, session.projectId);
    return selection;
  }

  /** 建队：建团队本体 + 协调员成员行 + 系统开张行；传 templateId 时同步/按序装配模板成员。 */
  createTeam(input: CreateTeamInput): Team {
    const templateId = input.templateId?.trim() || null;
    let template: TeamTemplate | null = null;
    if (templateId) {
      if (this.collaboration) throw validationError('保存的队伍需要通过选用入口完成装配');
      if (typeof this.teamStorage.getTeamTemplate !== 'function') {
        throw unsupported('团队模板读取（当前存储实现缺少 getTeamTemplate）', 'team_template_storage_missing');
      }
      const found = this.teamStorage.getTeamTemplate(templateId);
      if (!found) {
        throw notFound('TeamTemplate', templateId);
      }
      if (found.archivedAt !== null) {
        throw validationError(`团队模板「${found.name}」已归档，不能用于建队`);
      }
      template = found;
    }

    const teamReadonly = input.teamReadonly ?? template?.defaultReadonly ?? false;
    const team = this.teamStorage.createTeam({
      coordinatorSessionId: input.coordinatorSessionId,
      title: input.title,
      teamReadonly,
    });
    this.ensureCoordinatorMember(team);
    this.postSystem(team.id, `团队「${team.title}」已组建，协调会话已就位。`);

    if (template && template.members.length > 0) {
      this.provisionTemplateMembers(team, template);
    }
    return team;
  }

  private provisionTemplateMembers(team: Team, template: TeamTemplate): void {
    const DEFAULT_TEMPLATE_BRIEF = '按团队模板就位，待协调员分配任务';
    const failures: Array<{ name: string; message: string }> = [];
    const asyncQueue: TeamTemplateMember[] = [];
    let hitAsync = false;

    const toAddInput = (item: TeamTemplateMember): TeamAddMemberInput => ({
      teamId: team.id,
      name: item.name,
      brief: item.brief?.trim() || DEFAULT_TEMPLATE_BRIEF,
      role: item.role,
      modelId: item.modelId,
      enableWrite: item.enableWrite,
      enableMcp: item.enableMcp,
      enableSubagent: item.enableSubagent,
      workspaceMode: item.workspaceMode,
    });

    for (const item of template.members) {
      if (hitAsync || (item.workspaceMode !== 'inherit' && this.provisionWorkspacePort !== null)) {
        hitAsync = true;
        asyncQueue.push(item);
        continue;
      }
      try {
        const memberInput = toAddInput(item);
        const prepared = this.prepareAddMember(memberInput, { autoWake: false });
        const provision =
          prepared.requestedMode === 'inherit'
            ? {
                mode: 'inherit' as TeamWorkspaceMode,
                workspacePath: prepared.coordinator.workspaceRoot,
                notice: null as string | null,
              }
            : {
                mode: 'inherit' as TeamWorkspaceMode,
                workspacePath: prepared.coordinator.workspaceRoot,
                notice: `「${prepared.name}」请求 ${prepared.requestedMode} 副本：宿主尚未接入工作区副本能力（未注入 provisionWorkspace）。 本成员当前共用协调会话工作区（inherit）。`,
              };
        this.commitAddMember(prepared, provision, { autoWake: false });
      } catch (err) {
        failures.push({
          name: item.name,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (asyncQueue.length === 0) {
      if (failures.length > 0) {
        this.postSystem(
          team.id,
          `模板「${template.name}」部分成员装配失败：${failures.map((f) => `${f.name}（${f.message}）`).join('；')}。`,
        );
      }
      return;
    }

    const taskKey = `template:${team.id}`;
    const task = (async () => {
      for (const item of asyncQueue) {
        try {
          await this.addMember(toAddInput(item), { autoWake: false });
        } catch (err) {
          failures.push({
            name: item.name,
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (failures.length > 0) {
        this.postSystem(
          team.id,
          `模板「${template.name}」部分成员装配失败：${failures.map((f) => `${f.name}（${f.message}）`).join('；')}。`,
        );
      }
    })()
      .catch(() => {
        // 模板装配是建队后的附属收尾，避免未捕获拒绝
      })
      .finally(() => {
        if (this.inflight.get(taskKey) === task) {
          this.inflight.delete(taskKey);
        }
      });
    this.inflight.set(taskKey, task);
  }

  getTeam(teamId: string): Team | null {
    return this.teamStorage.getTeam(teamId);
  }

  getTeamByCoordinatorSession(sessionId: string): Team | null {
    return this.teamStorage.getTeamByCoordinatorSession(sessionId);
  }

  listTeams(includeArchived = false): Team[] {
    return this.teamStorage.listTeams(includeArchived);
  }

  setTitle(input: { teamId: string; title: string }): Team {
    return this.teamStorage.setTeamTitle(input.teamId, input.title);
  }

  setTeamReadonly(teamId: string, readonly: boolean): Team {
    const team = this.teamStorage.setTeamReadonly(teamId, readonly);
    this.emit({ type: 'team.readonly', teamId, readonly });
    return team;
  }

  /** 解散：归档留痕（不删），在跑的全中止，定时器与叙述者计时器一并收敛。 */
  disbandTeam(teamId: string): Team {
    this.requireTeam(teamId);
    for (const member of this.teamStorage.listTeamMembers(teamId)) {
      if (member.state === 'working') {
        this.runner?.cancel(member.sessionId);
        this.teamStorage.setTeamMemberState(member.id, 'stopped');
        this.emitMember(member.id);
      }
      this.inflight.delete(member.id);
    }
    for (const timer of this.teamStorage.listTeamTimers(teamId)) {
      this.clearTimerHandle(timer.id);
      this.teamStorage.deleteTeamTimer(timer.id);
    }
    this.clearNarratorTimer(teamId);
    const archived = this.teamStorage.archiveTeam(teamId, true);
    this.postSystem(teamId, `团队「${archived.title}」已解散归档（记录保留）。`);
    this.emit({ type: 'team.archived', teamId });
    return archived;
  }

  /** 协调员成员行：只有协调会话本身，没有独立子会话。缺了就补（老队/手工建队也成立）。 */
  ensureCoordinatorMember(team: Team): TeamMember {
    const existing = this.teamStorage
      .listTeamMembers(team.id)
      .find((member) => member.role === 'coordinator');
    if (existing) return existing;
    const coordinator = this.storage.getSession(team.coordinatorSessionId);
    if (!coordinator) throw notFound('Session', team.coordinatorSessionId);
    return this.teamStorage.createTeamMember({
      teamId: team.id,
      name: 'coordinator',
      role: 'coordinator',
      sessionId: coordinator.id,
      modelId: null,
      enableWrite: !this.teamStorage.getCollaborationStartForTeam?.(team.id),
      enableMcp: true,
      enableSubagent: true,
      workspaceMode: 'inherit',
      workspacePath: coordinator.workspaceRoot,
      spawnedByMemberId: null,
    });
  }

  // -------------------------------------------------------------- 成员生命周期

  /**
   * 拉一名成员：建 `kind='member'` 子会话 → 花名册入册 → brief 首条留言 → 唤醒开工。
   *
   * 施动者血缘的两个来源（优先级从高到低）：
   * 1. `options.spawnedByMemberId`——宿主/IPC 直接传入（服务内部调用最可靠）；
   * 2. `input.spawnedByMemberId`——契约 `TeamAddMemberInput` 的正式字段（工具层就这么传）。
   *
   * 为什么必须兜两层：两边各做一半会造成「血缘恒为 null」——工具层按契约字段传、
   * 服务只读第二参，于是执行员自拉的帮手谁都管不了（fail-closed 不报错、功能静默残废）。
   *
   * `options.autoWake=false`：只建不叫（建队批量装配、或测试里单独验状态机）。
   */
  private prepareAddMember(
    input: TeamAddMemberInput,
    options: { spawnedByMemberId?: string | null; autoWake?: boolean; preparing?: boolean } = {},
  ) {
    const team = this.requireTeam(input.teamId);
    if (team.archivedAt !== null) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamArchivedAdd'));
    }
    const coordinator = this.storage.getSession(team.coordinatorSessionId);
    if (!coordinator) throw notFound('Session', team.coordinatorSessionId);
    const selection = options.preparing ? null : this.assertTeamDispatch(team);
    if (selection?.mode === 'auto') {
      input = {
        ...input,
        enableWrite: input.enableWrite ?? false,
        enableMcp: input.enableMcp ?? false,
        model: input.model ?? (!input.providerId && !input.modelId ? selection.model : undefined),
      };
    }
    const profile = input.profileId && this.collaboration
      ? this.collaboration.resolveProfile(input.profileId, coordinator.projectId) : null;
    if (profile) {
      input = {
        ...input,
        providerId: input.providerId ?? (input.modelId ? null : profile.providerId),
        modelId: input.modelId ?? profile.modelId,
        enableWrite: profile.enableWrite && input.enableWrite !== false,
        enableMcp: profile.enableMcp && input.enableMcp !== false,
        workspaceMode: input.workspaceMode ?? profile.workspaceMode,
      };
      if (this.teamStorage.listTeamMembers(team.id).some((member) =>
        member.profileId === profile.assetId && member.state !== 'killed')) {
        throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.subagentExists'));
      }
    }

    const name = input.name.trim();
    if (!name) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.memberNameRequired'));
    if (/[\s@#]/.test(name)) {
      throw validationError(`成员名不能包含空格、@ 或 #（会被 @mention 解析误伤）：${name}`);
    }
    const role = input.role ?? 'executor';
    if (role === 'coordinator') {
      throw validationError('不能拉第二个协调员：协调员就是协调会话本身');
    }
    if (this.teamStorage.getTeamMemberByName(team.id, name)) {
      // 批量拉员里重名是单条失败，不整批回滚：调用方逐条捕获，这里只把话说明白。
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.memberNameTaken', { name: name }));
    }
    const brief = input.brief.trim();
    if (!brief) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.memberBriefRequired'));

    // 血缘兜两层：宿主第二参优先，其次契约字段（工具层走这条）。
    const spawnedByMemberId = options.spawnedByMemberId ?? input.spawnedByMemberId ?? null;
    const spawner = this.resolveSpawner(team, spawnedByMemberId);
    const requestedMode = input.workspaceMode ?? 'inherit';
    if (!isWorkspaceMode(requestedMode)) {
      throw validationError(`非法工作区模式：${requestedMode}`);
    }

    return {
      input,
      team,
      coordinator,
      name,
      role,
      brief,
      spawner,
      requestedMode,
      profilePrompt: profile?.systemPrompt,
    };
  }

  private commitAddMember(
    prepared: ReturnType<TeamService['prepareAddMember']>,
    provision: { mode: TeamWorkspaceMode; workspacePath: string; notice: string | null },
    options: { autoWake?: boolean; preparing?: boolean } = {},
  ): TeamMember {
    const { input, team, coordinator, name, role, brief, spawner } = prepared;
    const session = this.storage.createSession({
      title: `${team.title} · ${name}`.slice(0, 80),
      // 成员的 workspaceRoot 必须是**实际生效**的那条路径：
      // inherit=协调工作区；share/branch=数据目录之外的副本。
      // path-guard 的 roots 是逐会话按 workspaceRoot 求值的，所以这里赋值正确，成员的工具就只能在副本里写。
      workspaceRoot: provision.workspacePath,
      projectId: coordinator.projectId,
      kind: 'member',
      parentSessionId: coordinator.id,
      ...(input.providerId ? { providerId: input.providerId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
    });

    const member = this.teamStorage.createTeamMember({
      teamId: team.id,
      name,
      role,
      sessionId: session.id,
      modelId: input.modelId ?? null,
      providerId: input.providerId,
      profileId: input.profileId,
      duty: input.duty,
      model: input.model,
      profilePrompt: prepared.profilePrompt,
      enableWrite: input.enableWrite ?? true,
      enableMcp: input.enableMcp ?? false,
      enableSubagent: input.enableSubagent ?? false,
      // 切片 5：存**实际生效**的模式（降级时落 inherit），界面上不该显示一个没建成的 mode。
      workspaceMode: provision.mode,
      workspacePath: provision.workspacePath,
      spawnedByMemberId: spawner?.id ?? null,
    });

    this.joinChannels(team, member, input.channels);

    // brief 必须带 @名字：不带 mention 的留言叫不醒任何人（工具层对这点有专门提示）。
    if (!options.preparing) {
      this.appendMessage({
        teamId: team.id,
        sender: spawner?.name ?? 'coordinator',
        text: brief,
        mentions: [name],
        channel: TEAM_DEFAULT_CHANNEL,
        kind: 'post',
      });
      this.postSystem(team.id, `成员「${name}」（${roleLabel(role)}）已加入团队。`);
    }
    if (provision.notice) {
      // 降级原因、副本路径、npm install 提示都走系统行：用户与成员都看得见，不埋进返回值里。
      this.postSystem(team.id, provision.notice);
    }

    if (options.autoWake !== false) {
      this.tryWakeForAdd(team, member, brief);
    }
    // 软提醒必须在唤醒**之后**评估：新成员刚入册时还是 waiting，
    // 先算一遍会漏掉「把运行数推过线的那一个人」，提醒永远差一拍。
    this.checkSoftLimits(team.id);
    // 返回**当下**的花名册行：唤醒已经把状态推到 working，
    // 返回创建时的快照会让调用方（与工具层）看到过期状态。
    return this.teamStorage.getTeamMember(member.id) ?? member;
  }

  async addMember(
    input: TeamAddMemberInput,
    options: { spawnedByMemberId?: string | null; autoWake?: boolean; preparing?: boolean } = {},
  ): Promise<TeamMember> {
    const prepared = this.prepareAddMember(input, options);
    const provision = await this.resolveWorkspace(
      prepared.team,
      prepared.coordinator,
      prepared.name,
      prepared.requestedMode,
    );
    if ((this.collaboration || options.preparing) && provision.mode !== prepared.requestedMode) {
      throw validationError(provision.notice ?? '成员副本准备失败');
    }
    if (this.requireTeam(input.teamId).archivedAt) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamEnded'));
    if (!options.preparing) this.assertTeamDispatch(this.requireTeam(input.teamId));
    if (prepared.input.profileId && this.collaboration) {
      this.collaboration.resolveProfile(prepared.input.profileId, this.requireCoordinatorSession(prepared.coordinator.id).projectId);
    }
    return this.commitAddMember(prepared, provision, options);
  }

  /**
   * 唤醒：新起一轮（走 resume，不走队列），跑完自动睡下。
   *
   * 为什么是 fire-and-forget：一轮对话可能跑十几分钟，`add`/`post` 不能陪它等。
   * 失败不抛给调用方（发帖不该因为某个成员炸了而失败），但会落成 `stopped` 状态 + 系统行，
   * 让用户与协调员都看得见「它没跑起来」。
   */
  wakeMember(input: { teamId: string; memberId: string; prompt?: string }): void {
    const team = this.requireTeam(input.teamId);
    const member = this.requireMember(input.memberId);
    if (member.teamId !== team.id) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.memberNotInTeam'));
    this.assertTeamDispatch(team, member);
    if (member.state === 'killed') {
      throw validationError(`成员「${member.name}」已永久终止，不能再唤醒`);
    }
    if (member.role === 'coordinator') {
      // 协调员是用户的会话：叫醒它是用户的事，服务不能替用户开会话。
      throw validationError('协调员会话由用户驱动，不能被团队服务唤醒');
    }
    if (member.state === 'working') {
      // 已在跑：调用方应该走 inject，而不是再叠一轮（叠轮会抢租约、丢上下文）。
      return;
    }
    const runner = this.runner;
    if (!runner) {
      throw unsupported(
        '团队唤醒（宿主未接入会话运行器）',
        'team_runner_missing',
      );
    }

    const cursor = this.readCursor(member.id);
    const prompt = input.prompt ?? this.buildWakePrompt(team, member, cursor);
    /**
     * 精确模型当场解析（同步），同步失败会让这次唤醒直接不置 working——保持原有语义。
     * 模糊偏好要异步查 Key 与价格，这里**不**等待：原样交给 `runTurn`，
     * 由会话侧在真正发请求前解析。绝不能在这里 await——那会把「已置 working」与
     * 「轮次真正开始」之间拉开一个微任务窗口，让外部看到 working 却查不到运行租约。
     */
    let modelForTurn: CollaborationModelChoice | null | undefined = member.model ?? undefined;
    if (this.runner?.resolveModel && this.collaboration
      && !(member.model && 'preference' in member.model)) {
      const resolved = this.runner.resolveModel(member.sessionId, member.model, {
        providerId: member.providerId, modelId: member.modelId,
      });
      if (!(resolved instanceof Promise)) {
        this.effectiveModels.set(member.id, resolved);
        modelForTurn = resolved;
      }
    }
    this.teamStorage.setTeamMemberState(member.id, 'working');
    this.parkRequests.delete(member.sessionId);
    this.emitMember(member.id);

    const run = (async () => {
      try {
        await runner.runTurn({
          sessionId: member.sessionId,
          text: prompt,
          internal: true,
          ...(member.modelId ? { modelId: member.modelId } : {}),
          ...(member.providerId ? { providerId: member.providerId } : {}),
          ...(modelForTurn ? { model: modelForTurn } : {}),
        });
      } catch (err) {
        const fresh = this.teamStorage.getTeamMember(member.id);
        if (!fresh || fresh.state === 'killed') return;
        const cancelled =
          fresh.state === 'stopped' ||
          (isCoreError(err) && err.code === 'ABORTED') ||
          (err instanceof Error &&
            (err.name === 'AbortError' || /\b(aborted|cancelled|canceled)\b/i.test(err.message)));
        if (fresh.state !== 'stopped') {
          this.teamStorage.setTeamMemberState(member.id, 'stopped');
          this.emitMember(member.id);
        }
        if (!cancelled) {
          this.postSystem(
            team.id,
            `唤醒成员「${member.name}」失败：${err instanceof Error ? err.message : String(err)}（留言仍可复活它）`,
          );
        }
        return;
      }
      const fresh = this.teamStorage.getTeamMember(member.id);
      if (!fresh || fresh.state === 'killed' || fresh.state === 'stopped') return;
      /**
       * 模糊偏好由轮次内部解析，唤醒时并不回写生效模型。轮次结束后从会话读回真实使用的
       * 供应商与模型，看板才有「当前生效」可显示——否则「便宜点」成员那一行永远是空的。
       */
      const usedSession = this.storage.getSession(member.sessionId);
      if (usedSession?.providerId && usedSession.modelId) {
        this.effectiveModels.set(member.id, {
          providerId: usedSession.providerId,
          modelId: usedSession.modelId,
        });
      }
      // 轮次收尾 = 睡下：零租约、零消耗。租约由 SessionService 在 finally 释放。
      this.teamStorage.setTeamMemberState(member.id, 'waiting');
      this.writeCursor(member.id, {
        since: this.boardHead(team.id),
        mentionsOnly: true,
      });
      this.emitMember(member.id);
    })()
      .catch(() => {
        // 兜底：收尾阶段的存储异常不该变成未处理拒绝（进程会因此报警）。
      })
      .finally(() => {
        if (this.inflight.get(member.id) === run) {
          this.inflight.delete(member.id);
        }
      });

    this.inflight.set(member.id, run);
  }

  /**
   * 睡下（`team_wait` 的落地位）：成员置 waiting 并记续读游标。
   * 同时登记「本轮到此收尾」请求，SessionService 在工具步边界消费后优雅结束本轮——
   * 照 `exit_plan_mode`「工具改变轮次走向」的先例，工具层不碰轮次状态机。
   */
  parkMember(input: {
    teamId: string;
    memberId: string;
    since: number;
    mentionsOnly: boolean;
  }): void {
    const member = this.requireMember(input.memberId);
    if (member.teamId !== input.teamId) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.memberNotInTeam'));
    if (member.state === 'killed') return;
    this.teamStorage.setTeamMemberState(member.id, 'waiting');
    this.writeCursor(member.id, {
      since: Math.max(0, Math.trunc(input.since)),
      mentionsOnly: input.mentionsOnly,
    });
    this.parkRequests.add(member.sessionId);
    this.emitMember(member.id);
  }

  /** SessionService 每到一个工具步边界问一次：本轮是否已被 team_wait 请求收尾。 */
  consumeParkRequest(sessionId: string): boolean {
    return this.parkRequests.delete(sessionId);
  }

  /** 软停止：中止当前轮、置 stopped，留言可复活（与 kill 的区别只在能不能再叫醒）。 */
  stopMember(input: { teamId: string; memberId: string }): TeamMember {
    const member = this.requireMember(input.memberId);
    if (member.teamId !== input.teamId) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.memberNotInTeam'));
    if (member.state === 'killed') {
      throw validationError(`成员「${member.name}」已永久终止`);
    }
    this.runner?.cancel(member.sessionId);
    this.parkRequests.delete(member.sessionId);
    const updated = this.teamStorage.setTeamMemberState(member.id, 'stopped');
    this.emitMember(member.id);
    return updated;
  }

  /**
   * 全队急停（计划书切片 4「stopMember/stopAll 走 AbortController 真中断」）。
   *
   * 与 `kill` 的区别：`stop` 是**可复活**的暂停（留言/@就能叫回来），`kill` 是永久终止。
   * 与 `stopMember` 的区别：一次停全队，且**不抛错**——急停是救火动作，
   * 单个成员状态异常不该让「全部停下」按了没反应。已 killed 的跳过，coordinator 跳过（用户自己的会话）。
   *
   * 协调员也可以被停：它是用户的会话，急停时「全停」是字面意思，
   * 但这里是团队服务，停用户主会话会让用户莫名其妙——所以不碰，只通过 `cancel` 停成员子会话。
   */
  stopAll(teamId: string): { stopped: number } {
    this.requireTeam(teamId);
    this.peerPingPongHops.delete(teamId);
    let stopped = 0;
    let changed = false;
    for (const member of this.teamStorage.listTeamMembers(teamId)) {
      if (member.role === 'coordinator') continue;
      if (member.state === 'killed') continue;
      this.runner?.cancel(member.sessionId);
      this.parkRequests.delete(member.sessionId);
      // 只有「本来在干活」的算进 stopped；已经睡下的不必重复置状态（但状态仍统一收敛）。
      if (member.state === 'working') stopped += 1;
      if (member.state !== 'stopped') {
        this.teamStorage.setTeamMemberState(member.id, 'stopped');
        this.emitMember(member.id);
        changed = true;
      }
    }
    if (stopped > 0 || changed) {
      this.postSystem(teamId, `全队已急停：${stopped} 名在跑成员被中断（留言或 @ 可复活）。`);
    }
    return { stopped };
  }

  /**
   * 恢复全队已停止成员（G2）：筛选所有 `state === 'stopped'` 且非 `killed` 成员唤醒续跑。
   */
  resumeStopped(teamId: string): { resumed: number } {
    const team = this.requireTeam(teamId);
    if (team.archivedAt) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.memberCannotRestore'));
    }
    this.peerPingPongHops.delete(teamId);
    let resumed = 0;
    for (const member of this.teamStorage.listTeamMembers(teamId)) {
      if (member.role === 'coordinator') continue;
      if (member.state !== 'stopped') continue;
      this.wakeMember({ teamId, memberId: member.id });
      resumed += 1;
    }
    if (resumed > 0) {
      this.postSystem(teamId, `全队已恢复：已唤醒 ${resumed} 名已停止成员继续任务。`);
    }
    return { resumed };
  }

  /**
   * 永久终止：置 killed、中止在跑、清自有副本（切片 5 钩子）、收敛指向它的定时器。
   *
   * 所有权校验：协调员可终止任何人；被拉的帮手只能终止自己拉起的。
   * 施动者经第二参传入（契约 `TeamKillMemberInput` 没带调用者）。
   * 工具路径由 team-tools 先按成员上下文拒一次；IPC 路径请用 `killMemberAs(sessionId, ...)`，
   * 由服务按会话归属再判一次——**硬调路径不能只靠工具层的自觉**。
   */
  killMember(
    input: TeamKillMemberInput,
    options: { actorMemberId?: string | null } = {},
  ): TeamKillMemberOutcome {
    const member = this.requireMember(input.memberId);
    if (member.teamId !== input.teamId) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.memberNotInTeam'));
    if (member.role === 'coordinator') {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.coordinatorCannotTerminate'));
    }
    if (options.actorMemberId) {
      this.assertCanManageMember(options.actorMemberId, member);
    }
    if (member.state === 'killed') {
      return { killed: false, memberName: member.name, releasedWorkspace: null };
    }

    this.runner?.cancel(member.sessionId);
    this.parkRequests.delete(member.sessionId);
    this.inflight.delete(member.id);
    this.teamStorage.setTeamMemberState(member.id, 'killed');
    this.emitMember(member.id);

    const released = this.releaseWorkspaceHook?.(member) ?? null;
    for (const timer of this.teamStorage.listTeamTimers(input.teamId)) {
      if (timer.targetMemberId === member.name) {
        this.clearTimerHandle(timer.id);
        this.teamStorage.deleteTeamTimer(timer.id);
      }
    }
    this.postSystem(
      input.teamId,
      `成员「${member.name}」已永久终止${released ? `，副本已清理：${released}` : ''}。`,
    );
    // 杀完可能已经退回阈值以内：让软提醒的锁存复位，将来再越线才会重新提醒一次。
    this.checkSoftLimits(input.teamId);
    return { killed: true, memberName: member.name, releasedWorkspace: released };
  }

  /** 按施动会话终止：协调会话可终止任何人；成员会话只能终止自己拉起的帮手。 */
  killMemberAs(actorSessionId: string, input: TeamKillMemberInput): TeamKillMemberOutcome {
    const actor = this.resolveMemberContext(actorSessionId);
    if (!actor) {
      // 不是团队成员（例如用户在普通会话里操作 IPC）：按用户权限放行。
      return this.killMember(input);
    }
    return this.killMember(input, { actorMemberId: actor.memberId });
  }

  /**
   * 全队只读第二道地板（复核 UX-P1-2，供 `ExecutionGate.teamWriteGuard` 使用）。
   *
   * 返回 null=放行（非团队成员、或团队不是只读）；返回字符串=拒绝理由。
   * 为什么还要在闸里做：executor 按 schema/分发拦过是第一道，闸是写/删/命令的唯一必经路，
   * 新加工具或绕过 executor 的调用路径只有这里能兜住。协调员也被拦——「全队」是字面意思。
   */
  describeWriteDenial(sessionId: string): string | null {
    const context = this.resolveMemberContext(sessionId);
    if (!context) return null;
    if (!context.teamReadonly) return null;
    return `团队「${context.teamTitle}」当前处于全队只读，成员「${context.memberName}」不得写文件或执行命令。`;
  }

  /**
   * 热切模型：只改「下一轮用谁」，历史消息一条都不动。
   * 会话行与花名册行同时更新——只改一处会出现「界面显示 A、实际跑 B」。
   */
  setMemberModel(input: TeamSetMemberModelInput): TeamMember {
    const member = this.requireMember(input.memberId);
    if (member.teamId !== input.teamId) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.memberNotInTeam'));
    if (member.state === 'killed') {
      throw validationError(`成员「${member.name}」已永久终止，不能热切模型`);
    }
    if (member.role === 'coordinator') {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.coordinatorModel'));
    }
    const modelId = input.modelId === null || input.modelId === '' ? null : input.modelId;
    if (this.collaboration) {
      const choice = input.model ?? (modelId && input.providerId ? { providerId: input.providerId, modelId } : null);
      /**
       * 模糊偏好（preference）不在这里解析：它要异步核对 Key 与价格，而本方法同步返回。
       * 原样落库，交给唤醒路径在真正发请求前解析——「当下最便宜的可用模型」本就该在使用时算。
       */
      const explicitGuard = !choice || !('preference' in choice);
      const explicit = explicitGuard && this.runner?.resolveModel && (choice || modelId)
        ? this.runner.resolveModel(member.sessionId, choice, { modelId, providerId: input.providerId })
        : (choice ?? null);
      // 同步契约不接受异步结果；能走到这里的偏好分支已在上面跳过，出现 Promise 说明接线错了。
      if (explicit instanceof Promise) {
        throw unsupported('成员换模（当前接线只支持同步解析）', 'team_model_resolve_async');
      }
      const updated = this.teamStorage.updateTeamMember(member.id, { model: explicit });
      this.emitMember(member.id);
      return this.projectMemberModel(updated);
    }
    const updated = this.teamStorage.updateTeamMember(member.id, { modelId });
    const session = this.storage.getSession(member.sessionId);
    if (session) {
      this.storage.setSessionModel(member.sessionId, {
        providerId: session.providerId,
        modelId,
      });
    }
    this.emitMember(member.id);
    return updated;
  }

  setMemberFlags(
    memberId: string,
    patch: { enableWrite?: boolean; enableMcp?: boolean; enableSubagent?: boolean },
  ): TeamMember {
    const member = this.requireMember(memberId);
    if (member.state === 'killed') throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.terminatedMemberSettings'));
    const updated = this.teamStorage.updateTeamMember(memberId, patch);
    this.emitMember(member.id);
    return updated;
  }

  /** 在途唤醒全部收尾（测试与宿主退出用）。 */
  async settle(): Promise<void> {
    // 唤醒可能在收尾时又拉新的在途（帖子触发），循环到真的空为止。
    for (let guard = 0; guard < 50; guard += 1) {
      const pending = [...this.inflight.values()];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }

  // -------------------------------------------------------------- 留言板

  /**
   * 发留言：解析 @mention / @all / @#频道 → 落库 → 路由唤醒。
   *
   * 路由口径（与产品一致）：
   * - `dmTo` → 私聊，只叫收件人；
   * - `@all` → 叫醒全队（不含发送者、不含已终止、不含协调员——协调员是用户）；
   * - `@名` → 叫醒该成员；`@名` 也覆盖 `名-1..名-k` 整组；
   * - 对 `working` 的成员**不叠轮**，走既有 inject 插话通道（不打断它正在做的事）。
   */
  postMessage(input: TeamPostMessageInput): BoardMessage {
    const team = this.requireTeam(input.teamId);
    if (team.archivedAt !== null) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamArchivedPost'));
    }
    if (input.sender === 'coordinator') this.assertTeamDispatch(team);
    const sender = input.sender.trim();
    if (!sender) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.requiredMessageSender'));
    const text = input.text;
    if (!text.trim()) throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.requiredTeamMessage'));
    if (text.length > TEAM_MESSAGE_TEXT_MAX) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teamMessageLength', { limit: TEAM_MESSAGE_TEXT_MAX }));
    }

    const parsed = parseMentions(text);
    const dmTo = input.dmTo ?? null;
    const channel = dmTo
      ? TEAM_DEFAULT_CHANNEL
      : (parsed.channel ?? input.channel ?? TEAM_DEFAULT_CHANNEL).trim() || TEAM_DEFAULT_CHANNEL;
    if (!dmTo && channel !== TEAM_DEFAULT_CHANNEL) {
      const known = this.teamStorage.listTeamChannels(team.id).some((c) => c.name === channel);
      if (!known) {
        throw validationError(`频道「${channel}」不存在（先用 team channel 建频道）`);
      }
    }

    const message = this.appendMessage({
      teamId: team.id,
      sender,
      text,
      mentions: parsed.mentions,
      channel,
      kind: dmTo ? 'dm' : 'post',
      dmTo,
    });

    this.routeWake(team, message);
    this.notifyBoardActivity(team.id);
    // 一次性定时器的「提前取消」条件（复核 P1-a：不许留哑参数）。
    // 必须在**路由之后**判：先唤醒该醒的人，再取消「被这条来消息终止」的待命定时器。
    this.cancelTimersOnMessage(team, message);
    return message;
  }

  /**
   * 来消息即取消（`timer_condition` 的真消费点）。
   *
   * 语义（与 schedule 工具的 schema 描述一致）：
   * - `'never'`：不因消息取消（默认）；
   * - `'any'`：**任何**新留言到达即取消；
   * - 其它字符串：当成成员名——该成员（或 `@all` 广播）发了/被点名了才取消。
   *
   * 只作用于 pending 的 **once** 定时器：cron 是常驻节律，被一条消息取消掉会让人莫名其妙
   * （要停 cron 请显式删，本批未开放删除工具，收口时由 kill/disband 收敛）。
   *
   * 取消是**删除**而不是置 nextFireAt=null：once 定时器已经没有「下次」，
   * 留一行终结记录会让「谁设过什么」在多轮调度里越积越多，反而掩盖真正的历史。
   */
  private cancelTimersOnMessage(team: Team, message: BoardMessage): void {
    const timers = this.teamStorage.listTeamTimers(team.id);
    for (const timer of timers) {
      if (timer.kind !== 'once' || timer.nextFireAt === null) continue;
      const condition = timer.timerCondition?.trim();
      if (!condition || condition === 'never') continue;

      const matched =
        condition === 'any' ||
        condition === message.sender ||
        message.mentions.some((name) => name === condition) ||
        (condition === timer.targetMemberId && message.mentions.includes('all'));
      if (!matched) continue;

      this.clearTimerHandle(timer.id);
      this.teamStorage.deleteTeamTimer(timer.id);
      this.postSystem(
        team.id,
        `一次性定时器已按取消条件「${condition}」取消（触发于 seq ${message.seq} 的留言）。`,
      );
    }
  }

  /**
   * 留言板读取（`TeamToolPorts` 端口实现，无查看者身份）。
   *
   * **私聊按 fail-closed 处理**：端口签名（team-tools.ts 冻结）不带查看者，
   * 服务无从判断「这条私聊该不该给你看」。宁可先不给（漏了只是少看一条），
   * 也不能默认全给（漏一次就是全员能读别人私聊，且事后无从追溯读了什么）。
   *
   * 需要正确可见性的调用方用 `readBoardAs(viewer, input)`；工具面接上 viewer 后
   * 本方法即退化为「无 dm」的安全子集（见 #54 的接缝说明）。
   */
  readBoard(input: TeamReadBoardInput): BoardMessage[] {
    const messages = this.readMessages(input);
    return messages.filter((message) => message.kind !== 'dm');
  }

  private readMessages(input: TeamReadBoardInput): BoardMessage[] {
    return this.teamStorage.readTeamMessages(input.teamId, {
      ...(input.seqs !== undefined ? { seqs: input.seqs } : {}),
      ...(input.seqs === undefined && input.since !== undefined ? { since: input.since } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.channel !== undefined ? { channel: input.channel } : {}),
    });
  }

  /**
   * 按查看者过滤留言板的私聊（复核 P1-c / P2-c，#52 → #54）。
   *
   * 为什么必须在服务层做：`read_board` 是成员唯一的主通道，工具层拿到的是存储的全量行。
   * 不过滤的后果是**任何人能读到别人的私聊**——私聊的意义直接归零，且属计划书
   * 「频道与私聊：成员可见集」承诺的硬缺口。
   *
   * 可见口径（与 team-tools `wakesMember` 对齐，不能两处不一致）：
   * - `dm`：只有发送者本人、收件人、以及**管理/观察类角色**（协调员/叙述者/监哨）可见；
   * - `post` / `system`：频道内全量可见（频道可见集是发送侧的约定）。
   *
   * `viewer` 省略 = 宿主/用户视角（IPC 读板、看板），不裁剪——用户本来就该看到全量。
   */
  readBoardAs(viewer: TeamToolMemberContext | null, input: TeamReadBoardInput): BoardMessage[] {
    // 必须从**未过滤**的原始行开始：readBoard() 已按 fail-closed 剔掉 dm，
    // 在它的结果上再按查看者筛，会把「自己应得的私聊」也筛掉（发送者自己都读不到）。
    const messages = this.readMessages(input);
    if (!viewer) return messages;
    return messages.filter((message) => this.canViewMessage(viewer, message));
  }

  /** 这条留言对该查看者是否可见（纯函数式判断，供 readBoardAs 与将来的 IPC 过滤共用）。 */
  canViewMessage(viewer: TeamToolMemberContext, message: BoardMessage): boolean {
    if (message.kind !== 'dm') return true;
    if (message.sender === viewer.memberName) return true;
    if (message.dmTo !== null && message.dmTo === viewer.memberName) return true;
    // 管理/观察角色看全量：协调员要对用户汇总，叙述者/监哨要维护总览与盯异常。
    return viewer.role === 'coordinator' || viewer.role === 'narrator' || viewer.role === 'monitor';
  }

  /**
   * 成员身份系统提示（`SessionServiceOptions.team.describeMemberContext` 的实现）。
   *
   * 为什么必须有：不给成员身份，模型第一轮就不知道自己是谁、该把结果发哪，
   * 于是直接用 `ask_user_question` 打断用户，或者把结果写成一段普通聊天（谁也没收到）。
   * 文本由 team-tools 的 `buildTeamMemberContextText` 生成——工具面与内核面共用一份措辞，
   * 不各写一套（两套文案必然漂移成两种行为）。
   */
  describeMemberContext(sessionId: string): string | null {
    const member = this.resolveMemberContext(sessionId);
    if (!member) return null;
    const config = this.teamStorage.getTeamMember(member.memberId);
    const profile = this.teamStorage.getTeamMemberProfilePrompt?.(member.memberId);
    const start = member.role === 'coordinator' ? this.teamStorage.getCollaborationStartForTeam?.(member.teamId) : null;
    const automatic = start?.status === 'ready' &&
      (JSON.parse(start.intentJson) as CollaborationStartInput).selection.mode === 'auto';
    return [
      buildTeamMemberContextText(member, automatic),
      ...(profile ? [`## 专员通用设定\n${profile}`] : []),
      ...(config?.duty ? [`## 本队分工\n${config.duty}`] : []),
    ].join('\n\n');
  }

  /**
   * 把本服务适配成 `TeamTurnHooks`（宿主编排：`sessionService.attachTeamHooks(team.asTurnHooks())`）。
   * 返回的对象是**方法绑定**过的：直接传 `this` 会在解构调用时丢 `this`。
   */
  asTurnHooks(): TeamTurnHooks {
    return {
      describeMemberContext: (sessionId) => this.describeMemberContext(sessionId),
      consumeParkRequest: (sessionId) => this.consumeParkRequest(sessionId),
      assemblePlanTeam: (input, assertCurrent) => this.assemblePlanTeam(input, assertCurrent),
      hasActiveMembersForSession: (sessionId) => {
        for (const team of this.teamStorage.listTeams(false)) {
          if (team.coordinatorSessionId !== sessionId) continue;
          const members = this.teamStorage.listTeamMembers(team.id);
          if (members.some((m) => m.state === 'working')) return true;
        }
        return false;
      },
      onSessionSoftDeleted: (sessionId) => {
        const archivedIds: string[] = [];
        for (const team of this.teamStorage.listTeams(false)) {
          if (team.coordinatorSessionId !== sessionId || team.archivedAt !== null) continue;
          try {
            this.teamStorage.archiveTeam(team.id, true);
            archivedIds.push(team.id);
          } catch {
            // 归档单个团队失败不影响主会话软删收敛。
          }
        }
        return archivedIds;
      },
      onSessionUndoRestore: (teamIds) => {
        for (const teamId of teamIds) {
          try {
            this.teamStorage.archiveTeam(teamId, false);
          } catch {
            // 团队已删除或不存在时静默忽略。
          }
        }
      },
    };
  }

  boardHead(teamId: string): number {
    return this.teamStorage.getTeamBoardHeadSeq(teamId);
  }

  /**
   * 团队状态快照（status 工具 / TEAM_STATUS IPC / 胶囊团队卡共用）。
   * token 用量按 `team_members.session_id` join `usage_records` 聚合，不加新列（复核 P1-6）。
   */
  getStatus(teamId: string): TeamStatus {
    const team = this.requireTeam(teamId);
    this.ensureCoordinatorMember(team);
    const members = this.teamStorage.listTeamMembers(team.id).map((member) => this.projectMemberModel(member));
    const channels = this.teamStorage.listTeamChannels(team.id);
    const memberUsage: MemberUsage[] = [];
    const allRecords: UsageRecord[] = [];
    for (const member of members) {
      const records = deduplicateUsageRecords(this.storage.listUsageRecords(member.sessionId));
      allRecords.push(...records);
      memberUsage.push(buildMemberUsage(member, records));
    }
    return {
      team,
      members,
      channels,
      boardHeadSeq: this.boardHead(team.id),
      memberUsage,
      totalUsage: aggregateUsageTotals(allRecords),
    };
  }

  private projectMemberModel(member: TeamMember): TeamMember {
    const effective = this.effectiveModels.get(member.id) ?? null;
    const selected = member.model && 'providerId' in member.model ? member.model : null;
    const pending = selected && (selected.providerId !== effective?.providerId || selected.modelId !== effective?.modelId)
      ? selected : null;
    return {
      ...member, ...(selected ? { providerId: selected.providerId, modelId: selected.modelId } : {}),
      effectiveModel: effective, pendingModel: pending,
    };
  }

  /**
   * 成员提问汇总：成员的 `ask_user_question` 被剥掉后，统一走「发帖 @协调员」。
   * 这里做成服务方法而不是让模型自己拼字符串：提问格式（谁问的、问什么、给了哪些选项）要稳定，
   * 协调员汇总弹卡时才不会拿到五种写法的同一件事。
   */
  postQuestion(input: {
    teamId: string;
    memberName: string;
    question: string;
    options?: string[];
    context?: string;
  }): BoardMessage {
    const lines = [`@coordinator ${input.memberName} 需要你拍板：${input.question.trim()}`];
    if (input.options && input.options.length > 0) {
      lines.push('', '候选（供汇总成卡片）：');
      input.options.forEach((option, index) => lines.push(`${index + 1}. ${option}`));
    }
    if (input.context?.trim()) {
      lines.push('', `背景：${input.context.trim()}`);
    }
    lines.push('', '（成员的 ask_user_question 已按团队口径汇总到协调员，由协调员统一向用户确认。）');
    return this.postMessage({
      teamId: input.teamId,
      sender: input.memberName,
      text: lines.join('\n'),
    });
  }

  // -------------------------------------------------------------- 频道

  createChannel(input: {
    teamId: string;
    name: string;
    members: string[];
    createdBy: string;
  }): TeamChannel {
    return this.teamStorage.createTeamChannel(input);
  }

  listChannels(teamId: string): TeamChannel[] {
    return this.teamStorage.listTeamChannels(teamId);
  }

  /** 成员入频道：频道 members 是「可见名单」，空数组=全队可见。 */
  private joinChannels(team: Team, member: TeamMember, channels?: string[]): void {
    if (!channels || channels.length === 0) return;
    // 用 Map 而不是数组快照：循环里新建的频道必须立刻可见，否则同名重复会撞 (team_id,name) 唯一键。
    const existing = new Map(this.teamStorage.listTeamChannels(team.id).map((c) => [c.name, c]));
    for (const raw of channels) {
      const name = raw.trim();
      if (!name || name === TEAM_DEFAULT_CHANNEL) continue;
      const channel = existing.get(name);
      if (!channel) {
        existing.set(
          name,
          this.teamStorage.createTeamChannel({
            teamId: team.id,
            name,
            members: [member.name],
            createdBy: member.name,
          }),
        );
        continue;
      }
      if (channel.members.length === 0 || channel.members.includes(member.name)) continue;
      // 有限可见频道：存储没有「改成员集」的方法（频道主键是 (team_id,name)），
      // 本切片不重造频道（那会丢历史可见性），只如实告知协调员需要手工调整。
      this.postSystem(
        team.id,
        `频道「${name}」是限可见频道且不含「${member.name}」；本切片未开放频道成员编辑，` +
          `该成员暂不在此频道。`,
      );
    }
  }

  // -------------------------------------------------------------- 工具端口：成员上下文

  /** 按会话解析成员身份：非团队成员（含已终止、团队已归档）一律 null。 */
  resolveMemberContext(sessionId: string): TeamToolMemberContext | null {
    const session = this.storage.getSession(sessionId);
    if (!session) return null;
    let team: Team | null = null;
    if (session.kind === 'member' && session.parentSessionId) {
      team = this.teamStorage.getTeamByCoordinatorSession(session.parentSessionId);
    } else if (session.kind === 'main') {
      team = this.teamStorage.getTeamByCoordinatorSession(session.id);
    }
    if (!team || team.archivedAt !== null) return null;
    const member = this.teamStorage
      .listTeamMembers(team.id)
      .find((item) => item.sessionId === sessionId);
    if (!member || member.state === 'killed') return null;
    return this.toMemberContext(team, member);
  }

  /**
   * 队内同域读豁免的查询接缝：给定会话，返回本队全部成员工作区根；
   * 非团队成员 / 团队已归档 / 成员已终止一律 null。
   *
   * 宿主把它接到 `ExecutionGateOptions.teamPeerRoots`（一行 lambda 即可）：
   * `teamPeerRoots: (sessionId) => teamService.peerWorkspaceRoots(sessionId)`，
   * gate 的 `authorizeRead` 用它合成「队内互读免审批」判据。三条口径：
   * - **按域不按角色**：返回全队（含协调员行）的 workspacePath，不区分谁在读谁；
   * - **已终止成员的副本不再算同域**：人都没了，其副本不该继续给别人免审批背书；
   * - **只供读豁免消费**：写/删/命令的判定不看这个列表（写仍限各自根）。
   *
   * 去重：inherit 成员与协调员共用同一条根，列表里只留一份。
   */
  peerWorkspaceRoots(sessionId: string): readonly string[] | null {
    const workspaces = this.listPeerWorkspaces(sessionId);
    if (!workspaces) return null;
    const roots = new Set<string>();
    for (const item of workspaces) {
      roots.add(item.workspacePath);
    }
    return roots.size > 0 ? [...roots] : null;
  }

  /**
   * 队内活跃成员工作区映射（供 `[peer:<memberName>]/...` 展示与回读解析，含协调员，不含 killed）。
   * 排序：协调员优先，其余按花名册顺序——共用工作区归因稳定为协调员，独立副本归因各自成员名。
   */
  listPeerWorkspaces(sessionId: string): readonly PeerWorkspaceEntry[] | null {
    const context = this.resolveMemberContext(sessionId);
    if (!context) return null;
    const members = this.teamStorage.listTeamMembers(context.teamId);
    const sorted = [...members].sort((a, b) => {
      if (a.role === 'coordinator' && b.role !== 'coordinator') return -1;
      if (b.role === 'coordinator' && a.role !== 'coordinator') return 1;
      return 0;
    });
    const entries: PeerWorkspaceEntry[] = [];
    for (const member of sorted) {
      if (member.state === 'killed') continue;
      const root = member.workspacePath.trim();
      if (root.length > 0) {
        entries.push({ memberName: member.name, workspacePath: root });
      }
    }
    return entries.length > 0 ? entries : null;
  }

  /** `team models`：可选模型清单（宿主可按 provider 配置注入；缺省空=只有「继承」）。 */
  listModels(): readonly TeamModelOption[] {
    return [];
  }

  // -------------------------------------------------------------- 定时器

  scheduleTimer(input: TeamScheduleTimerInput): TeamTimer {
    const timer = this.teamStorage.createTeamTimer({
      teamId: input.teamId,
      targetMemberId: input.targetMemberId,
      kind: input.kind,
      durationSeconds: input.durationSeconds,
      cronExpr: input.cronExpr,
      maxIterations: input.maxIterations,
      isDaemon: input.isDaemon,
      exactTiming: input.exactTiming,
      timerCondition: input.timerCondition,
      nextFireAt: input.nextFireAt,
    });
    this.armTimer(timer);
    return timer;
  }

  /**
   * 到点扫描：把 `next_fire_at <= now` 的定时器全部兑现。
   * 一次/周期共用一条路径；周期按 cron 重算下一次，达到 maxIterations 后终结（nextFireAt=null，记录保留）。
   */
  sweepTimers(nowIso?: string): { fired: number } {
    const now = nowIso ?? this.clock.nowIso();
    const due = this.teamStorage.listDueTeamTimers(now);
    let fired = 0;
    for (const timer of due) {
      if (this.fireTimer(timer)) fired += 1;
    }
    return { fired };
  }

  private fireTimer(timer: TeamTimer): boolean {
    // 先在内存里取时钟（测试用可推进时钟，不要混用 Date.now）。
    const nowMs = this.clock.nowMs();
    // 先落库再唤醒：万一唤醒崩了，至少不会每次重启都重复触发同一次。
    const firedCount = timer.firedCount + 1;
    let nextFireAt: string | null = null;
    if (timer.kind === 'cron' && timer.cronExpr) {
      const reached = timer.maxIterations !== null && firedCount >= timer.maxIterations;
      /**
       * cron 一律**按表达式续排**，何时终结只由 `maxIterations` 决定。
       *
       * 为什么**不能**用 `isDaemon` 决定「续不续排」（复核 #76 纠正了我先前写错的语义）：
       * `isDaemon` 在 AGY 口径里是「**任务收口之后**是否继续常驻触发」，不是「周期性还是一发」。
       * 若拿它当「非 daemon 只响一次」，最常用的 `schedule({cron:'0 9 * * *'})`（每天早九点提醒）
       * 会在第一次触发后就 `nextFireAt=null`，第二天起静默失效，而且 `maxIterations` 永远到不了。
       *
       * 本批尚未引入「任务收口」事件源（那是目标/收口流程的事），所以 `isDaemon` 字段已接线、
       * 语义留待收口事件源落地时生效——这一句写在契约注释与这里，避免下批误以为它已全面生效。
       */
      nextFireAt = reached ? null : nextCronFireAt(timer.cronExpr, nowMs, this.clock);
    }
    const updated = this.teamStorage.updateTeamTimer(timer.id, { firedCount, nextFireAt });
    this.clearTimerHandle(timer.id);

    const team = this.teamStorage.getTeam(timer.teamId);
    if (!team || team.archivedAt !== null) return true;

    const target = timer.targetMemberId
      ? this.teamStorage.getTeamMemberByName(team.id, timer.targetMemberId)
      : this.teamStorage
          .listTeamMembers(team.id)
          .find((member) => member.role === 'coordinator') ?? null;
    if (!target) {
      this.postSystem(
        team.id,
        `定时器 ${timer.id} 到点，但目标成员「${timer.targetMemberId ?? '协调员'}」已不在花名册，本次跳过。`,
      );
      return true;
    }
    if (target.state === 'killed') {
      this.clearTimerHandle(timer.id);
      this.teamStorage.deleteTeamTimer(timer.id);
      return true;
    }
    if (target.role === 'coordinator') {
      // 协调员由用户驱动，不能自动开会话：改成留言提醒，用户回来就能看到。
      this.appendMessage({
        teamId: team.id,
        sender: 'system',
        text: `@coordinator 定时器到点（${timer.kind}），提醒你回来处理团队「${team.title}」。`,
        mentions: ['all'],
        kind: 'system',
      });
      this.notifyBoardActivity(team.id);
      return true;
    }

    try {
      this.wakeMember({
        teamId: team.id,
        memberId: target.id,
        prompt: `定时器到点（${timer.kind}${timer.cronExpr ? `：${timer.cronExpr}` : ''}，第 ${firedCount} 次）。请按 brief 继续推进，完成后用 post_message 汇报。`,
      });
    } catch (err) {
      this.postSystem(
        team.id,
        `定时器到点但唤醒「${target.name}」失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (updated.nextFireAt) this.armTimer(updated);
    return true;
  }

  private armTimer(timer: TeamTimer): void {
    this.clearTimerHandle(timer.id);
    if (!timer.nextFireAt) return;
    const dueMs = Date.parse(timer.nextFireAt);
    if (Number.isNaN(dueMs)) return;
    const rawDelay = dueMs - this.clock.nowMs();
    /**
     * `exactTiming` 的语义（本批真消费，不是哑参数）：
     * - **true** = 必须准点，不做抖动；
     * - **false** = 允许抖动（默认），打散整点任务，避免同一毫秒堆在一起。
     *
     * 抖动只作用于 **cron**：一次性的 `duration_seconds` 是「N 秒后叫醒我」，
     * 抖 0..999ms 既不会打散任何负载（单发本来就不撞车），又会把「5 秒后」变成「5.7 秒后」——
     * 用户感知得到的不准，换不来任何收益。
     *
     * 抖动幅度固定为 0..999ms 的**确定性**偏移（由 timer.id 派生，同一定时器每次抖同样多）：
     * 用随机抖动会让测试与「到底几点触发」都不可复现，而确定性偏移同样能打散负载。
     */
    const jitterMs = timer.exactTiming || timer.kind !== 'cron' ? 0 : deterministicJitterMs(timer.id);
    const delay = rawDelay + jitterMs;
    const handle = this.scheduler.setTimer(() => {
      const fresh = this.teamStorage.getTeamTimer(timer.id);
      if (!fresh || !fresh.nextFireAt) {
        this.timerHandles.delete(timer.id);
        return;
      }
      if (Date.parse(fresh.nextFireAt) - this.clock.nowMs() > 1000) {
        // 时钟未到（定时器因上限分段重挂或测试时钟冻结）：继续等。
        this.armTimer(fresh);
        return;
      }
      this.fireTimer(fresh);
    }, Math.min(Math.max(0, delay), MAX_TIMEOUT_MS));
    this.timerHandles.set(timer.id, handle);
  }

  private clearTimerHandle(timerId: string): void {
    const handle = this.timerHandles.get(timerId);
    if (handle === undefined) return;
    this.scheduler.clearTimer(handle);
    this.timerHandles.delete(timerId);
  }

  // -------------------------------------------------------------- 系统角色：叙述者

  /**
   * 叙述者防抖：静默 `silentMs` 或积压 `backlog` 帖才醒一次。
   *
   * 为什么必须防抖：叙述者是「每条留言都想重写总览」的角色，逐帖醒一次会把 token 用量顶到天上
   * （计划书 P1-4 的复核结论）。这里用「每次活动重置计时器」实现静默期：真的安静了才叫它。
   *
   * 没有叙述者成员时**照样**维护基础总览（宿主代写、零模型成本）：
   * 看板不能因为队伍还没配叙述者就空一块（计划书「无叙述者显示基础状态摘要不空白」）。
   */
  notifyBoardActivity(teamId: string): void {
    if (!this.narratorEnabled) return;
    const head = this.boardHead(teamId);
    const view = this.teamStorage.getTeamView(teamId);
    const unread = head - (view?.asOfSeq ?? 0);
    if (unread >= this.narratorBacklog) {
      // 积压太多：不再等静默，立刻刷一次。
      this.clearNarratorTimer(teamId);
      void this.flushNarrator(teamId);
      return;
    }

    this.clearNarratorTimer(teamId);
    const handle = this.scheduler.setTimer(() => {
      this.narratorTimers.delete(teamId);
      void this.flushNarrator(teamId);
    }, this.narratorSilentMs);
    this.narratorTimers.set(teamId, handle);
  }

  /**
   * 立刻刷一次总览：宿主代写 `team_views`（不走模型工具写盘），可选再叫醒叙述者补文字。
   * 写库先行、唤醒在后：即使模型挂了，看板也有一份可读的基础总览，不会空白。
   */
  async flushNarrator(teamId: string): Promise<TeamView | null> {
    if (this.narratorRunning.has(teamId)) return this.teamStorage.getTeamView(teamId);
    this.narratorRunning.add(teamId);
    try {
      const view = this.writeNarratorView(teamId);
      const narrator = this.findSystemMember(teamId, 'narrator');
      if (narrator && narrator.state !== 'killed' && narrator.state !== 'working' && this.runner) {
        try {
          this.wakeMember({
            teamId,
            memberId: narrator.id,
            prompt: `留言板已更新到 seq ${view?.asOfSeq ?? 0}。请读增量后用你的方式刷新总览；总览数据由宿主代写入库，不要尝试写文件。`,
          });
        } catch {
          // 叙述者叫不醒不影响基础总览已经落库这件事。
        }
      }
      return view;
    } finally {
      this.narratorRunning.delete(teamId);
    }
  }

  /** 宿主代写总览：结构化 JSON（任务卡/阶段/风险）+ asOfSeq 游标。 */
  writeNarratorView(teamId: string): TeamView | null {
    const team = this.teamStorage.getTeam(teamId);
    if (!team) return null;
    const members = this.teamStorage.listTeamMembers(teamId);
    const head = this.boardHead(teamId);
    const recent = head > 0 ? this.teamStorage.readTeamMessages(teamId, { since: Math.max(0, head - 12), limit: 12 }) : [];
    const working = members.filter((member) => member.state === 'working' && member.role !== 'coordinator');
    const waiting = members.filter((member) => member.state === 'waiting' && member.role !== 'coordinator');
    const view = {
      headline:
        working.length > 0
          ? `「${team.title}」进行中：${working.length} 人干活，${waiting.length} 人待命`
          : `「${team.title}」暂无成员在跑：${waiting.length} 人待命`,
      phase: working.length > 0 ? 'working' : 'idle',
      asOfSeq: head,
      members: members.map((member) => ({
        name: member.name,
        role: member.role,
        state: member.state,
      })),
      recent: recent.map((message) => ({
        seq: message.seq,
        from: message.sender,
        channel: message.channel,
        preview: message.text.slice(0, 120),
      })),
      risks: [] as string[],
    };
    return this.teamStorage.saveTeamView({
      teamId,
      viewJson: JSON.stringify(view),
      asOfSeq: head,
    });
  }

  /** 偏好沉淀（反馈按钮 → 宿主代写 prefs_md）。 */
  saveNarratorPrefs(teamId: string, prefsMd: string): TeamView {
    return this.teamStorage.saveTeamView({ teamId, prefsMd });
  }

  /** 叙述者的自定义页（沙箱 iframe 渲染；体积与坏 JSON 的校验在存储层）。 */
  saveNarratorHtml(teamId: string, viewHtml: string): TeamView {
    const view = this.teamStorage.saveTeamView({ teamId, viewHtml });
    this.emit({ type: 'team.view', teamId, view });
    return view;
  }

  getView(teamId: string): TeamView | null {
    return this.teamStorage.getTeamView(teamId);
  }

  private clearNarratorTimer(teamId: string): void {
    const handle = this.narratorTimers.get(teamId);
    if (handle === undefined) return;
    this.scheduler.clearTimer(handle);
    this.narratorTimers.delete(teamId);
  }

  private findSystemMember(teamId: string, role: TeamMemberRole): TeamMember | null {
    return this.teamStorage.listTeamMembers(teamId).find((member) => member.role === role) ?? null;
  }

  // -------------------------------------------------------------- 系统角色：监哨

  /**
   * 监哨巡检（默认关）：盯卡死、盯用量异常增长，异常发帖 @协调员。
   * 「卡死」判据用事实而非猜测：状态是 working，但既没有在途唤醒、运行器也说没在跑。
   */
  sweepMonitor(): { alerts: number } {
    if (!this.monitorEnabled) return { alerts: 0 };
    let alerts = 0;
    const now = this.clock.nowMs();
    for (const team of this.teamStorage.listTeams(false)) {
      for (const member of this.teamStorage.listTeamMembers(team.id)) {
        if (member.state !== 'working' || member.role === 'coordinator') continue;
        if (this.inflight.has(member.id)) continue;
        if (this.runner?.isRunning(member.sessionId)) continue;
        const lease = this.storage.getSessionLease(member.sessionId);
        const leaseAlive = lease !== null && Date.parse(lease.expiresAt) > now;
        if (leaseAlive) continue;
        this.teamStorage.setTeamMemberState(member.id, 'stopped');
        this.emitMember(member.id);
        this.appendMessage({
          teamId: team.id,
          sender: 'system',
          text: `@coordinator 监哨发现：成员「${member.name}」状态是 working 但没有在跑的轮次和有效租约，已收敛为 stopped（留言可复活它）。`,
          mentions: ['all'],
          kind: 'system',
        });
        alerts += 1;
      }
    }
    return { alerts };
  }

  // -------------------------------------------------------------- 崩溃恢复

  /**
   * 启动巡检：照 `recoverStaleSessionRuns` 先例把「库里说在跑、实际没跑」的成员收敛掉。
   *
   * 为什么必须收敛：`working` 是「零租约」承诺的反面——一个假 working 会让花名册永远显示有人在干活，
   * 用户等一个不存在的进度。判定依据是租约与在途表，不是时间猜测。
   *
   * 同一次巡检还负责**孤儿成员会话收敛**（复核 P2-d）：删协调会话时 `teams`/`team_members`
   * 走 CASCADE 清掉，但 `kind='member'` 子会话不挂外键，会留在库里变成孤儿。
   * 处置口径是**软删**不硬删：历史轮次与用量还要能回查，硬删会连 usage_records 一起销毁。
   */
  recoverOnStartup(): { members: number; timers: number; alerts: number; orphans: number } {
    let members = 0;
    let orphans = 0;
    const now = this.clock.nowMs();
    // 有队的成员会话（一次全量取，避免每个会话都查一遍）。
    const ownedSessions = new Set<string>();
    for (const team of this.teamStorage.listTeams(true)) {
      for (const member of this.teamStorage.listTeamMembers(team.id)) {
        ownedSessions.add(member.sessionId);
      }
    }
    for (const team of this.teamStorage.listTeams(false)) {
      this.ensureCoordinatorMember(team);
      for (const member of this.teamStorage.listTeamMembers(team.id)) {
        if (member.state !== 'working' || member.role === 'coordinator') continue;
        if (this.inflight.has(member.id) || this.runner?.isRunning(member.sessionId)) continue;
        const lease = this.storage.getSessionLease(member.sessionId);
        const leaseAlive = lease !== null && Date.parse(lease.expiresAt) > now;
        if (leaseAlive) continue;
        // 先把该会话里停在 running 的轮次收口（与停止键同一路径），再把成员置 stopped。
        this.storage.recoverStaleSessionRuns(member.sessionId);
        this.teamStorage.setTeamMemberState(member.id, 'stopped');
        this.emitMember(member.id);
        this.postSystem(
          team.id,
          `成员「${member.name}」上次运行未正常收尾（进程中断），已安全收敛为 stopped；发帖或 @它 可复活。`,
        );
        members += 1;
      }

      // 定时器巡检：终结的清掉句柄，到点的立即兑现，未来的重挂。
      for (const timer of this.teamStorage.listTeamTimers(team.id)) {
        if (!timer.nextFireAt) {
          this.clearTimerHandle(timer.id);
          continue;
        }
        this.armTimer(timer);
      }
    }
    const { fired } = this.sweepTimers();
    const { alerts } = this.sweepMonitor();

    // 孤儿成员会话：`kind='member'` 但没有任何花名册行认领它（协调会话被删后的遗留）。
    // 只软删：历史轮次与用量要能回查，硬删会连 usage_records 一起级联销毁。
    const staleSessions = this.storage.listAllSessions();
    for (const session of staleSessions) {
      if (session.kind !== 'member') continue;
      if (session.deletedAt !== null) continue;
      if (ownedSessions.has(session.id)) continue;
      try {
        this.storage.deleteSession(session.id, false);
        orphans += 1;
      } catch {
        // 单个会话软删失败不阻断巡检：下次启动会再试一次。
      }
    }
    return { members, timers: fired, alerts, orphans };
  }

  /** 后台巡检入口（宿主定时调用；测试可直接调上面的方法）。 */
  runMaintenance(): { fired: number; alerts: number } {
    const { fired } = this.sweepTimers();
    const { alerts } = this.sweepMonitor();
    return { fired, alerts };
  }

  // -------------------------------------------------------------- 内部：路由与写入

  private routeWake(team: Team, message: BoardMessage): void {
    if (message.sender === 'system') return;
    const members = this.teamStorage.listTeamMembers(team.id);
    const targets = new Map<string, TeamMember>();

    if (message.dmTo) {
      const dmTarget = members.find((member) => member.name === message.dmTo);
      if (dmTarget) targets.set(dmTarget.id, dmTarget);
    } else {
      const broadcast = message.mentions.includes('all');
      for (const member of members) {
        if (member.name === message.sender) continue;
        if (!mentionTargetsName(message.mentions, member.name)) continue;
        /**
         * `@all` 不唤醒系统角色（复核 P2-a）。
         *
         * 叙述者有 20 秒防抖：@all 每次广播都把它叫醒，等于把防抖架空了——token 大头就在这里。
         * 监哨默认关，但一旦开启，@all 也只会让它白醒一次（它的职责是自己巡检，不是读广播）。
         * 两者仍可被 `@叙述者名` / `@监哨名` 精确唤醒——真要它们立刻动作时点名即可。
         */
        if (broadcast && (member.role === 'narrator' || member.role === 'monitor')) continue;
        targets.set(member.id, member);
      }
    }

    const coordinatorMember = members.find((member) => member.role === 'coordinator');
    const isCoordinatorOrUser =
      message.sender === 'coordinator' ||
      message.sender === 'user' ||
      (coordinatorMember !== undefined && message.sender === coordinatorMember.name);
    if (isCoordinatorOrUser) {
      this.peerPingPongHops.set(team.id, 0);
    }

    const wakeTargets = [...targets.values()].filter(
      (target) => target.state !== 'killed' && target.role !== 'coordinator',
    );
    if (!isCoordinatorOrUser && wakeTargets.length > 0) {
      const prevHops = this.peerPingPongHops.get(team.id) ?? 0;
      const nextHops = prevHops + 1;
      this.peerPingPongHops.set(team.id, nextHops);
      if (nextHops > MAX_PEER_PINGPONG_HOPS) {
        if (prevHops <= MAX_PEER_PINGPONG_HOPS) {
          this.postSystem(
            team.id,
            `检测到无协调员/用户介入的连续成员互 @ 已达 ${MAX_PEER_PINGPONG_HOPS} 次上限（由「${message.sender}」触发），已熔断停止自动唤醒同级，请向 @coordinator 汇总。`,
          );
        }
        return;
      }
    }

    for (const target of wakeTargets) {
      if (!this.runner) continue;

      if (target.state === 'working') {
        // 正在干活：插话，不叠轮。sender 名要带上，否则模型不知道这话是谁说的。
        try {
          this.assertTeamDispatch(team, target);
          this.runner.inject({
            sessionId: target.sessionId,
            text: `[团队留言 seq ${message.seq}] ${message.sender}：${message.text}`,
            internal: true,
          });
        } catch (err) {
          this.postSystem(
            team.id,
            `给「${target.name}」插话失败：${err instanceof Error ? err.message : String(err)}`,
          );
        }
        continue;
      }

      try {
        this.wakeMember({
          teamId: team.id,
          memberId: target.id,
          prompt: this.buildWakePrompt(team, target, this.readCursor(target.id), message),
        });
      } catch (err) {
        this.postSystem(
          team.id,
          `唤醒「${target.name}」失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  private buildWakePrompt(
    team: Team,
    member: TeamMember,
    cursor: MemberCursor | null,
    trigger?: BoardMessage,
  ): string {
    const since = cursor?.since ?? 0;
    // 唤醒提示里的增量同样要过私聊可见性：否则「睡着的成员被叫醒时」
    // 会在提示词里读到别人的私聊（read_board 做过过滤也不能堵这条路上漏）。
    const memberContext = this.toMemberContext(team, member);
    const pending = this.teamStorage
      .readTeamMessages(team.id, { since, limit: 8 })
      .filter((message) => this.canViewMessage(memberContext, message));
    const lines = [
      `你在团队「${team.title}」里被唤醒（成员名：${member.name}，角色：${roleLabel(member.role)}）。`,
    ];
    if (trigger) {
      lines.push(`直接触发：seq ${trigger.seq} · ${trigger.sender}：${trigger.text.slice(0, 400)}`);
    }
    if (pending.length > 0) {
      lines.push('', `自你上次睡下（seq ${since}）后有 ${pending.length} 条留言：`);
      for (const message of pending.slice(0, 8)) {
        lines.push(`- #${message.seq} ${message.sender}：${message.text.slice(0, 200)}`);
      }
      lines.push('', `要读全量用 read_board({since: ${since}})。`);
    } else {
      lines.push('', `留言板自 seq ${since} 后没有新内容。`);
    }
    lines.push(
      '',
      '做完本步职责后用 post_message 汇报实质结果并默认 @coordinator 汇总（仅在确需同级接力或核对时才点名对应成员，禁止无实质进展的客套确认或互 @ 乒乓）；等待回复或无事可做时用 team_wait 睡下（零消耗），不要反复 read_board 轮询。',
    );
    return lines.join('\n');
  }

  private appendMessage(input: {
    teamId: string;
    sender: string;
    text: string;
    mentions?: string[];
    channel?: string;
    kind?: TeamMessageKind;
    dmTo?: string | null;
  }): BoardMessage {
    const message = this.teamStorage.appendTeamMessage({
      teamId: input.teamId,
      sender: input.sender,
      text: input.text,
      mentions: input.mentions ?? [],
      channel: input.channel ?? TEAM_DEFAULT_CHANNEL,
      kind: input.kind ?? 'post',
      dmTo: input.dmTo ?? null,
    });
    this.emit({ type: 'board.message', teamId: input.teamId, message });
    return message;
  }

  private postSystem(teamId: string, text: string): BoardMessage {
    return this.appendMessage({
      teamId,
      sender: 'system',
      text,
      mentions: [],
      channel: TEAM_DEFAULT_CHANNEL,
      kind: 'system',
    });
  }

  private tryWakeForAdd(team: Team, member: TeamMember, brief: string): void {
    // 没接运行器（CLI/单测）时只建不叫：状态留在 waiting，不会假称 working。
    if (!this.runner) return;
    try {
      this.wakeMember({ teamId: team.id, memberId: member.id, prompt: brief });
    } catch (err) {
      this.postSystem(
        team.id,
        `成员「${member.name}」已入册，但唤醒失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 软提醒：只提醒不拦（设计裁决：不设硬限制，防呆靠一句话）。 */
  private checkSoftLimits(teamId: string): void {
    const members = this.teamStorage
      .listTeamMembers(teamId)
      .filter((member) => member.role !== 'coordinator' && member.state !== 'killed');
    const running = members.filter((member) => member.state === 'working').length;
    const over = running > this.maxRunning || members.length > this.maxMembers;
    if (!over) {
      this.softReminded.delete(teamId);
      return;
    }
    if (this.softReminded.has(teamId)) return;
    this.softReminded.add(teamId);
    this.appendMessage({
      teamId,
      sender: 'system',
      text:
        `@coordinator 提醒：当前同时运行 ${running} 名成员、在册 ${members.length} 名（阈值 ${this.maxRunning}/${this.maxMembers}）。` +
        '不拦你，只是提醒一句——人越多，token 用量和协调成本涨得越快。',
      mentions: ['all'],
      kind: 'system',
    });
  }

  private resolveSpawner(team: Team, spawnedByMemberId: string | null): TeamMember | null {
    if (!spawnedByMemberId) return null;
    const spawner = this.teamStorage.getTeamMember(spawnedByMemberId);
    if (!spawner || spawner.teamId !== team.id) {
      throw localizedValidationError((locale) => translate(locale, 'errors.coreTeam.teammateRequired'));
    }
    if (spawner.state === 'killed') {
      throw validationError(`施动成员「${spawner.name}」已终止，不能再拉帮手`);
    }
    return spawner;
  }

  /** 所有权判据：协调员放行；其余只能管自己拉起的帮手。 */
  private assertCanManageMember(actorMemberId: string, target: TeamMember): void {
    const actor = this.teamStorage.getTeamMember(actorMemberId);
    if (!actor) throw validationError(`施动成员不存在：${actorMemberId}`);
    if (actor.role === 'coordinator') return;
    if (target.spawnedByMemberId !== actor.id) {
      throw validationError(
        `成员「${actor.name}」只能管理自己拉起的帮手；「${target.name}」不是它拉起的。`,
      );
    }
  }

  // -------------------------------------------------------------- 内部：游标与查询

  private readCursor(memberId: string): MemberCursor | null {
    const cached = this.cursors.get(memberId);
    if (cached) return cached;
    const stored = this.storage.getAppState?.(`${CURSOR_KEY_PREFIX}${memberId}`);
    if (stored && typeof stored === 'object') {
      const record = stored as { since?: unknown; mentionsOnly?: unknown };
      if (typeof record.since === 'number' && Number.isFinite(record.since)) {
        const cursor: MemberCursor = {
          since: Math.max(0, Math.trunc(record.since)),
          mentionsOnly: record.mentionsOnly !== false,
        };
        this.cursors.set(memberId, cursor);
        return cursor;
      }
    }
    return null;
  }

  private writeCursor(memberId: string, cursor: MemberCursor): void {
    this.cursors.set(memberId, cursor);
    try {
      this.storage.setAppState?.(`${CURSOR_KEY_PREFIX}${memberId}`, cursor);
    } catch {
      // 游标是优化项：落库失败只影响唤醒时的上下文摘要，不影响状态机。
    }
  }

  /** 花名册行 → 工具端口上下文（同一份映射，避免两处各写一套字段）。 */
  private toMemberContext(team: Team, member: TeamMember): TeamToolMemberContext {
    return {
      teamId: team.id,
      teamTitle: team.title,
      memberId: member.id,
      memberName: member.name,
      role: member.role,
      teamReadonly: team.teamReadonly,
      enableWrite: member.enableWrite,
      enableMcp: member.enableMcp,
      enableSubagent: member.enableSubagent,
      spawnedByMemberId: member.spawnedByMemberId,
      workspacePath: member.workspacePath,
      // U4-B（#244/#248 方案 A）：把实际生效的工作区模式带给文案生成方，
      // 让它只对 share/branch 副本成员写「改完要提交」指引，inherit 成员不看到无关指令。
      workspaceMode: member.workspaceMode,
    };
  }

  private requireTeam(teamId: string): Team {
    const team = this.teamStorage.getTeam(teamId);
    if (!team) throw notFound('Team', teamId);
    return team;
  }

  private requireMember(memberId: string): TeamMember {
    const member = this.teamStorage.getTeamMember(memberId);
    if (!member) throw notFound('TeamMember', memberId);
    return member;
  }

  /** 按名字找成员（工具层用名字寻址；id 是内部稳定标识）。 */
  findMemberByName(teamId: string, name: string): TeamMember | null {
    return this.teamStorage.getTeamMemberByName(teamId, name);
  }

  private emitMember(memberId: string): void {
    const member = this.teamStorage.getTeamMember(memberId);
    if (!member) return;
    this.emit({ type: 'member.state', teamId: member.teamId, member });
  }

  private emit(event: TeamEvent): void {
    if (!this.onEvent) return;
    try {
      this.onEvent(event);
    } catch {
      // 事件是旁路：广播失败不能让已经成立的状态回滚。
    }
  }
}

// ---------------------------------------------------------------- 纯函数

function isWorkspaceMode(value: string): value is TeamWorkspaceMode {
  return value === 'inherit' || value === 'share' || value === 'branch';
}

/**
 * 确定性抖动（0..999ms）：同一定时器每次排程抖同样多。
 * 为什么不用 Math.random：抖动只需打散「整点挤在一起」，不需要不可复现；
 * 可复现的偏移让「为什么它晚了 700ms」变成可查的事实，也让测试能钉死。
 */
function deterministicJitterMs(seed: string): number {
  let hash = 0;
  for (let index = 0; index < seed.length; index += 1) {
    hash = (hash * 31 + seed.charCodeAt(index)) % 1000;
  }
  return hash;
}

function sumNullable(values: Array<number | null>): number {
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

/**
 * 成员用量：字段口径与 `MemberUsage` 一致（设计裁决：只有真实 token 数，没有金额）。
 * `cacheReadTokens`/`cacheWriteTokens` 单列，「缓存命中 = inputTokens - uncachedInputTokens」由界面算。
 */
function buildMemberUsage(member: TeamMember, records: readonly UsageRecord[]): MemberUsage {
  return {
    memberId: member.id,
    memberName: member.name,
    role: member.role,
    sessionId: member.sessionId,
    callCount: records.length,
    inputTokens: sumNullable(records.map((record) => record.inputTokens)),
    uncachedInputTokens: sumNullable(records.map((record) => record.uncachedInputTokens)),
    outputTokens: sumNullable(records.map((record) => record.outputTokens)),
    cacheReadTokens: sumNullable(records.map((record) => record.cacheReadTokens)),
    cacheWriteTokens: sumNullable(records.map((record) => record.cacheWriteTokens)),
    reasoningTokens: sumNullable(records.map((record) => record.reasoningTokens)),
    totalTokens: sumNullable(records.map((record) => record.totalTokens)),
  };
}

/** 团队合计（与成员单列同口径）。 */
export function sumTeamUsage(usages: readonly MemberUsage[]): UsageTotals {
  return {
    callCount: usages.reduce((total, usage) => total + usage.callCount, 0),
    inputTokens: usages.reduce((total, usage) => total + usage.inputTokens, 0),
    outputTokens: usages.reduce((total, usage) => total + usage.outputTokens, 0),
    cacheReadTokens: usages.reduce((total, usage) => total + usage.cacheReadTokens, 0),
    cacheWriteTokens: usages.reduce((total, usage) => total + usage.cacheWriteTokens, 0),
    reasoningTokens: usages.reduce((total, usage) => total + usage.reasoningTokens, 0),
    totalTokens: usages.reduce((total, usage) => total + usage.totalTokens, 0),
    cacheHitRate: null,
  };
}
