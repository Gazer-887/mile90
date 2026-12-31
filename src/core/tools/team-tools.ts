import type {
  BoardMessage,
  CollaborationCatalog,
  CollaborationModelChoice,
  CollaborationScope,
  CollaborationStartInput,
  CollaborationStartResult,
  CreateTeamInput,
  JsonObject,
  JsonValue,
  Team,
  TeamAddMemberInput,
  TeamChannel,
  TeamKillMemberInput,
  TeamMember,
  TeamMemberRole,
  TeamPostMessageInput,
  TeamReadBoardInput,
  TeamSetMemberModelInput,
  TeamStatus,
  TeamTemplate,
  TeamTemplateMember,
  TeamTimer,
  TeamTimerKind,
  TeamWorkspaceMode,
  SaveTeamTemplateInput,
} from '../../shared/contracts.js';
import {
  TEAM_DEFAULT_CHANNEL,
  TEAM_MEMBER_ROLES,
  TEAM_MESSAGE_TEXT_MAX,
  TEAM_WORKSPACE_MODES,
} from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { scopeCovers } from '../collaboration-scope.js';
import { CoreError, unsupported, validationError } from '../errors.js';
import type { PeerWorkspaceEntry } from '../security/path-guard.js';
import type { ToolExecutionContext, ToolServiceDeps } from './file-tools.js';
import { isTeamToolName, TEAM_TOOL_NAMES, type TeamToolName, type ToolName } from './schemas.js';

/**
 * 「当前上下文不允许」的拒绝错误。
 *
 * 为什么不用 APPROVAL_DENIED：那个码在 provider/tools.ts 里是**致命**的
 * （`isFatalToolErrorCode`）——一次工具名选错就会把成员整轮掐断，已经跑了十分钟的
 * 活全丢。角色/只读拒绝要的是「这门锁着、换个办法」，不是「你违抗了用户裁决」。
 * UNSUPPORTED 在这里的语义是准确的：该工具在本会话不可用。仍然硬拒——文件一个字节都不会写。
 */
export function teamToolDenied(message: string, detail: string): CoreError {
  return new CoreError('UNSUPPORTED', message, { recoverable: true, detail });
}

/**
 * 团队工具族（M4 切片 3）：team / post_message / read_board / team_wait / send_message / schedule。
 *
 * 三层防线，缺一层都能被绕过：
 * 1. **schema 裁剪**（schemas.ts + executor.getSchemas）：不在角色清单里的工具根本不出现在本轮
 *    工具清单里——模型看不到入口，就不会照着参数瞎编。
 * 2. **分发侧硬拒**（本文件的 `explainTeamToolDenial`）：剥 schema 只是「不给入口」，
 *    模型硬拼一个 tool_call 仍然会打到 executeTool；这里按 sessionId 查出的成员角色再拒一次。
 * 3. **写地板**（`isTeamMemberWriteDenied`）：只读角色 / 全队只读 / 关掉写开关时，
 *    文件写与命令在**进入 ExecutionGate 之前**就被拦下，不依赖审批器「碰巧不批」。
 *
 * 工具实现不碰存储，只经 `TeamToolPorts` 这一组端口调用 TeamService（切片 2，并行开发）。
 * 为什么是端口而不是直接 import TeamService：工具层要能独立单测（stub 端口即完整覆盖），
 * 也避免切片 2/3 互相卡住编译。端口签名一律用 contracts.ts 的冻结契约类型。
 */

// ---------------------------------------------------------------- 成员上下文与端口

/**
 * 模型上下文里可用的成员身份（由 TeamService 按 sessionId 解析）。
 * 非团队成员返回 null——团队工具整体不暴露，普通会话不会看到假入口。
 */
export interface TeamToolMemberContext {
  teamId: string;
  teamTitle: string;
  memberId: string;
  /** 队内唯一花名册名（@mention 寻址用）。 */
  memberName: string;
  role: TeamMemberRole;
  /** 全队只读一键开关的当前值。 */
  teamReadonly: boolean;
  enableWrite: boolean;
  /** 工具清单、检索和执行按会话身份使用的 MCP 开关。 */
  enableMcp: boolean;
  enableSubagent: boolean;
  /** 谁拉起的（成员自拉帮手）；null=协调员直接创建。 */
  spawnedByMemberId: string | null;
  workspacePath: string;
  /**
   * 工作区隔离模式。职责文案要按它分岔：独立副本（share/branch）里的改动必须先提交
   * 才合得回主副本，而 inherit 成员共用协调工作区、根本没有分支可合——
   * 对后者讲「记得 git commit」是无效指令，还会让它以为自己漏了一步。
   */
  workspaceMode: TeamWorkspaceMode;
}

/** `team models` 的一行：可分配给成员的模型。 */
export interface TeamModelOption {
  providerId: string;
  modelId: string;
  /** 界面/模型可读名；缺省用 modelId。 */
  label?: string;
}

/** 拉员结果：成功项与失败项分开，批量里一个失败不掩盖其他成功的。 */
export interface TeamAddMemberOutcome {
  members: TeamMember[];
  failures: Array<{ name: string; message: string }>;
}

/** 终止成员结果（服务层负责删自有副本、收敛定时器）。 */
export interface TeamKillMemberOutcome {
  killed: boolean;
  memberName: string;
  /** 已释放的副本路径；inherit 成员为 null。 */
  releasedWorkspace: string | null;
}

/** 定时器落地参数：与 `createTeamTimer` 存储入参一一对应（nextFireAt 由工具层算好）。 */
export interface TeamScheduleTimerInput {
  teamId: string;
  /** 成员名；null=唤醒协调员。 */
  targetMemberId: string | null;
  kind: TeamTimerKind;
  durationSeconds: number | null;
  cronExpr: string | null;
  maxIterations: number | null;
  isDaemon: boolean;
  exactTiming: boolean;
  timerCondition: string | null;
  nextFireAt: string;
}

/**
 * 工具层需要的团队能力。TeamService 实现这一个接口即可接线；
 * 未实现的可选方法会得到如实的「宿主未接入」错误，而不是静默失败。
 */
export interface TeamToolPorts {
  describeWriteDenial?(sessionId: string): string | null;
  /** 按会话解析成员身份；非团队成员返回 null。 */
  resolveMemberContext(sessionId: string): TeamToolMemberContext | null;
  getStatus(teamId: string): TeamStatus;
  postMessage(input: TeamPostMessageInput): BoardMessage;
  /**
   * 读留言板（**无查看者身份**）。
   *
   * @deprecated 新代码一律用 `readBoardAs`。这个方法只是成员读板的安全降级路径：
   * 签名里没有「谁在读」，就无从判断某条私聊该不该给这个人看，因此只返回不含 `dm` 的安全子集。
   * 它存在的意义是「至少有板可读」，**不是正确可见性**——用它会让成员读不到发给自己的私聊。
   */
  readBoard(input: TeamReadBoardInput): BoardMessage[];
  /**
   * 读留言板（**带查看者身份**）：按查看者过滤私聊。
   *
   * 成员真正读板必须走这条：`dm` 只对发送者、收件人与管理/观察角色（协调员/叙述者/监哨）
   * 可见，与 `team_wait` 的唤醒口径同源。不实现就退化为上面的 fail-closed 子集——
   * 成员会读不到**发给自己的**私聊，但绝不会读到别人的。
   */
  readBoardAs?(viewer: TeamToolMemberContext, input: TeamReadBoardInput): BoardMessage[];
  /**
   * 拉一名成员（批量已由工具层展开；brief 是它自己的首条留言）。
   *
   * 施动者血缘走 `TeamAddMemberInput.spawnedByMemberId`（契约字段，协调员已解冻新增）：
   * 「谁拉的帮手」决定它日后归谁管（`assertCanManageTarget`）。工具层手里就有 `member.memberId`，
   * 不传这条血缘会永久是 null —— 成员自拉的帮手谁都管不了，「自拉帮手」能力对模型等于不可用。
   */
  addMember(input: TeamAddMemberInput): TeamMember | Promise<TeamMember>;
  setMemberModel(input: TeamSetMemberModelInput): TeamMember;
  /** 服务层必须校验「只能终止自己拉起的帮手」。 */
  killMember(input: TeamKillMemberInput): TeamKillMemberOutcome;
  setTitle(input: { teamId: string; title: string }): Team;
  createChannel(input: {
    teamId: string;
    name: string;
    members: string[];
    createdBy: string;
  }): TeamChannel;
  /** 睡下：把成员置 waiting 并记下续读游标（零租约、零消耗）。 */
  parkMember(input: {
    teamId: string;
    memberId: string;
    since: number;
    mentionsOnly: boolean;
  }): void | Promise<void>;
  /** 落 team_timers（重启巡检按 nextFireAt 恢复）。 */
  scheduleTimer(input: TeamScheduleTimerInput): TeamTimer;
  listModels?(): readonly TeamModelOption[];
  /** 当前会话是否允许对话直接建队（存在且未删的主会话、且当前无未归档团队）。 */
  canCreateTeam?(sessionId: string): boolean;
  /** 对话直接建队（支持可选 templateId 装配成员）。 */
  createTeam?(input: CreateTeamInput): Team;
  collaborationCatalog?(sessionId: string): CollaborationCatalog;
  hasCollaborationLibrary?(): boolean;
  collaborationStart?(input: CollaborationStartInput): Promise<CollaborationStartResult>;
  draftTeamRoster?(teamId: string): SaveTeamTemplateInput;
  /** 将审阅确认后的持久队伍方案写入协作库（需过修订号 CAS 与范围校验）。 */
  saveTeamRoster?(input: SaveTeamTemplateInput): TeamTemplate;
  /** 校验待保存名单中引用的专员是否覆盖目标生效范围。 */
  validateTeamRosterScope?(members: readonly TeamTemplateMember[], scope: CollaborationScope): void;
  /** 解析协调会话关联的项目作用域；无关联项目返回 null。 */
  resolveSessionScope?(sessionId: string): CollaborationScope | null;
  /** 返回活跃队友工作区映射（用于 `[peer:<memberName>]/...` 展示与回读）。 */
  listPeerWorkspaces?(sessionId: string): readonly PeerWorkspaceEntry[] | null;
}

export interface TeamToolRuntime {
  /** null = 宿主没有接团队能力（CLI/单测）：团队工具整体不暴露。 */
  ports: TeamToolPorts | null;
  clock?: ClockPort;
  /** 宿主交互确认卡（apply 持久化变更必经通道；缺失时降级仅返回草案，绝不写库）。 */
  askUserQuestions?: ToolServiceDeps['askUserQuestions'];
}

// ---------------------------------------------------------------- 角色 → 工具清单

const ALL_TEAM_TOOLS: readonly TeamToolName[] = TEAM_TOOL_NAMES;

/** 只读角色：写文件与命令在 schema 与分发两处都被剥掉。 */
const READ_ONLY_ROLES: ReadonlySet<TeamMemberRole> = new Set(['verifier', 'narrator', 'monitor']);

/** 会落盘或执行外部命令的工具——只读角色/全队只读/关掉写开关时一律拦。 */
export const TEAM_MEMBER_WRITE_TOOLS = [
  'write_file',
  'edit_file',
  'delete_file',
  'run_command',
] as const satisfies readonly ToolName[];

/**
 * 查表用的字符串集合。为什么不直接用上面的元组做 `includes`：
 * 元组是 `"write_file" | ...` 字面量类型，拿任意 `toolName: string` 去比会编译失败——
 * 而这里的入参本来就是一个可能来自模型/分发表的自由字符串，按集合成员判断才是真实语义。
 */
const TEAM_MEMBER_WRITE_TOOL_SET: ReadonlySet<string> = new Set<string>(TEAM_MEMBER_WRITE_TOOLS);

export function isTeamMemberWriteTool(toolName: string): boolean {
  return TEAM_MEMBER_WRITE_TOOL_SET.has(toolName);
}

export function isReadOnlyMemberRole(role: TeamMemberRole): boolean {
  return READ_ONLY_ROLES.has(role);
}

/**
 * 这个成员本轮该看到哪些团队工具。
 *
 * - 协调员：全量管理（team/post/read/wait/send/schedule）。
 * - 执行员：post/read/wait/schedule；开了「自拉帮手」才多一个 team
 *   （拉了帮手也要靠 team status 看花名册，所以 team 一并给，动作侧再按角色限）。
 * - 复核员：只读 + 留言（post/read/wait）。team_wait 是零权限的睡等出口，
 *   不给它复核员只能不停轮询烧额度。
 * - 叙述者：只读板（read）。总览由宿主代写入库，模型不需要写工具。
 * - 监哨：只读板 + 发帖（异常要 @协调员），同样给睡等出口。
 */
export function resolveTeamToolNames(member: TeamToolPolicyInput): TeamToolName[] {
  const { role } = member;
  const allowed = new Set<TeamToolName>();

  if (role === 'coordinator') {
    for (const name of ALL_TEAM_TOOLS) allowed.add(name);
    return [...ALL_TEAM_TOOLS];
  }

  allowed.add('read_board');
  if (role === 'narrator') {
    return ALL_TEAM_TOOLS.filter((name) => allowed.has(name));
  }

  allowed.add('post_message');
  allowed.add('team_wait');

  if (role === 'executor') {
    allowed.add('schedule');
    if (member.enableSubagent) {
      allowed.add('team');
    }
  }

  return ALL_TEAM_TOOLS.filter((name) => allowed.has(name));
}

export type TeamToolPolicyInput = Pick<
  TeamToolMemberContext,
  'role' | 'teamReadonly' | 'enableWrite' | 'enableSubagent' | 'spawnedByMemberId'
>;

/**
 * 本会话该剥掉的非团队工具（schema 层第一道）。
 *
 * 成员提问必须走留言板汇总（协调员统一弹卡），所以成员没有 ask_user_question；
 * 计划模式是用户的会话动作，成员也不该自己退出计划模式。
 *
 * 返回类型刻意是 `ToolName[]` 而不是 `string[]`：剥错了名字（拼写、改名）不会报错，
 * 只会静默地什么都没剥——用真类型把这条路堵死。
 */
export function resolveTeamOmittedTools(member: TeamToolPolicyInput): ToolName[] {
  const omitted = new Set<ToolName>();

  if (isReadOnlyMemberRole(member.role) || member.teamReadonly || !member.enableWrite) {
    for (const name of TEAM_MEMBER_WRITE_TOOLS) omitted.add(name);
  }
  if (member.role !== 'coordinator') {
    omitted.add('ask_user_question');
    omitted.add('exit_plan_mode');
  }
  return [...omitted];
}

/**
 * 分发侧第二道：这个成员能不能用这个工具。返回拒绝理由（null=放行）。
 *
 * 与 `resolveTeamToolNames` / `resolveTeamOmittedTools` 必须同源——两处都改就两处都测，
 * 只改一处会立刻出现「清单里没有但硬调成功」的缝隙。
 */
export function explainTeamToolDenial(member: TeamToolMemberContext, toolName: string): string | null {
  if (isTeamToolName(toolName)) {
    if (!resolveTeamToolNames(member).includes(toolName)) {
      return `当前角色（${roleLabel(member.role)}）没有 ${toolName} 工具的权限，该调用被拒绝。请改用留言板（post_message）说明需求。`;
    }
    if (toolName === 'schedule' && member.role !== 'coordinator' && member.role !== 'executor') {
      return `当前角色（${roleLabel(member.role)}）不能设定时唤醒。`;
    }
    return null;
  }

  if (isTeamMemberWriteTool(toolName)) {
    if (member.teamReadonly) {
      return `团队「${member.teamTitle}」当前处于全队只读，成员不得写文件或执行命令（${toolName} 已拒绝）。`;
    }
    if (isReadOnlyMemberRole(member.role)) {
      return `当前角色（${roleLabel(member.role)}）为只读审查角色，不得写文件或执行命令（${toolName} 已拒绝）。`;
    }
    if (!member.enableWrite) {
      return `成员「${member.memberName}」的写文件开关是关闭的（${toolName} 已拒绝）。需要写请留言请协调员开启。`;
    }
    return null;
  }

  if (toolName === 'ask_user_question' && member.role !== 'coordinator') {
    return '团队成员不能直接向用户提问：请用 post_message 在留言板 @协调员，由它汇总后统一向你确认。';
  }
  if (toolName === 'exit_plan_mode' && member.role !== 'coordinator') {
    return '计划模式属于协调会话：成员不能自行退出计划模式，请留言 @协调员 处理。';
  }
  return null;
}

/** 写地板：只读角色 / 全队只读 / 关掉写开关，命中即拒（供 executor 在进 gate 前调用）。 */
export function isTeamMemberWriteDenied(member: TeamToolMemberContext, toolName: string): boolean {
  return isTeamMemberWriteTool(toolName) && explainTeamToolDenial(member, toolName) !== null;
}

export function roleLabel(role: TeamMemberRole): string {
  switch (role) {
    case 'coordinator':
      return '协调员';
    case 'executor':
      return '执行员';
    case 'verifier':
      return '复核员';
    case 'narrator':
      return '叙述者';
    case 'monitor':
      return '监哨';
    default:
      return role;
  }
}

export const AUTOMATIC_TEAM_DISPATCH_GUIDANCE =
  '先用 team(action="status") 查看现有成员。将可并行的独立工作拆开，用 team(action="add") 按需拉员，' +
  '在 brief 中给出首个任务。用 post_message @已有成员分派后续任务，用 read_board 核对他们的结果。' +
  '只开启任务需要的权限，由宿主照常审批。无需派活时可以直接回复用户。';

/**
 * 成员身份注入文本（session-service 拼进该系统提示）。
 * 不给它会怎样：成员不知道自己是谁、该把结果发哪，第一轮就会用 ask_user_question 直接问用户。
 */
export function buildTeamMemberContextText(member: TeamToolMemberContext, automatic = false): string {
  const lines = [
    '## 你在这个团队里的身份',
    `- 团队：${member.teamTitle}（teamId=${member.teamId}）`,
    `- 你的名字：${member.memberName}（角色：${roleLabel(member.role)}）`,
    `- 你的工作区：${member.workspacePath}`,
  ];
  if (automatic && member.role === 'coordinator') {
    lines.push('', '## 即时自动编队', AUTOMATIC_TEAM_DISPATCH_GUIDANCE);
    if (member.teamReadonly) lines.push('团队当前是全队只读，成员不得写文件或执行命令。');
    return lines.join('\n');
  }
  lines.push(
    member.spawnedByMemberId
      ? `- 你是被 ${member.spawnedByMemberId} 拉起来的帮手，直接向它汇报。`
      : '- 你由协调员直接创建，直接向协调员汇报。',
    '',
    '## 协作规矩',
    '- 留言板是主通道：有实质结论或需要接力时再 post_message 发结果（默认 @协调员 汇总，仅在确需同级协助时才点名对应成员，禁止无新进展的相互 @ 客套），不要只说「已完成」。',
    '- 需要用户拍板时，post_message @协调员 说明要问什么，由协调员统一汇总弹卡；不要直接问用户。',
    '- 在等别人回话时用 team_wait 睡下（零消耗），不要反复 read_board 轮询。',
  );
  if (member.teamReadonly) {
    lines.push('- 团队当前是全队只读：不要尝试写文件或执行命令，改了也会被拒绝。');
  } else if (isReadOnlyMemberRole(member.role)) {
    lines.push('- 你的角色是只读审查：不要尝试写文件或执行命令，发现问题用留言说明。');
  } else if (member.workspaceMode !== 'inherit') {
    // 独立副本（share/branch）里的改动**必须先提交**才合得回主副本：
    // 合并判据是「有没有新提交」，不是「文件有没有变」。不写这条，成员改完就报完成，
    // 协调员去合并会被如实拒绝（「还有未提交的改动」），活看着做完了却进不了主仓。
    // inherit 成员共用协调工作区、没有分支可合，对它们讲提交是无效指令，故按模式分岔。
    lines.push(
      '- 你在独立副本里工作：改完文件要 `git add` 并 `git commit`（提交信息写清做了什么），' +
        '否则合并会因「没有提交」而被拒；提交后再 post_message 报结果。',
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- team_wait 收尾标记

/**
 * `team_wait` 的「本轮到此收尾」标记。
 *
 * 为什么不在这里直接结束轮次：工具层看不到轮次状态机。session-service 照
 * `exit_plan_mode`「工具改变轮次走向」的先例识别这个标记后优雅收尾（停车、零租约）。
 */
export const TEAM_WAIT_RESULT_KIND = 'team_wait_park';

export function isTeamWaitParkResult(output: unknown): boolean {
  return (
    typeof output === 'object' &&
    output !== null &&
    (output as Record<string, unknown>).kind === TEAM_WAIT_RESULT_KIND
  );
}

// ---------------------------------------------------------------- 参数工具

function asObject(raw: unknown, toolName: string): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw validationError(`${toolName} 参数必须为对象`);
  }
  return raw as Record<string, unknown>;
}

function readString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function readBoolean(obj: Record<string, unknown>, keys: readonly string[]): boolean | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function readPositiveInt(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      throw validationError(`参数 ${keys[0]} 必须为正整数`);
    }
    return value;
  }
  return undefined;
}

/** 非负整数：`since` 这类游标允许 0（= 从头读），不能套上面的「正整数」。 */
function readNonNegativeInt(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw validationError(`参数 ${keys[0]} 必须为非负整数`);
    }
    return value;
  }
  return undefined;
}

/** 成员名要能当 @mention 用：不许空白、@、#，长度 1..60。 */
function assertMemberName(name: string, field: string): string {
  const trimmed = name.trim();
  if (!trimmed) {
    throw validationError(`${field} 不能为空`);
  }
  if (trimmed.length > 60) {
    throw validationError(`${field} 不能超过 60 字符`);
  }
  if (/[\s@#]/.test(trimmed)) {
    throw validationError(`${field} 不能包含空格、@ 或 #（会被 @mention 解析误伤）：${trimmed}`);
  }
  return trimmed;
}

function toJsonValue(value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (typeof value === 'object') {
    const out: JsonObject = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue;
      out[key] = toJsonValue(item);
    }
    return out;
  }
  return null;
}

// ---------------------------------------------------------------- cron（5 段）

interface CronField {
  readonly min: number;
  readonly max: number;
  readonly values: ReadonlySet<number>;
}

interface CronSpec {
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
  /** 日与周同时被限定（都不是 `*`）时按 cron 惯例取「或」。 */
  domRestricted: boolean;
  dowRestricted: boolean;
}

/** 5 段 cron 的最大搜索范围：闰年 + 余量。找不到就如实返回 null，不瞎猜。 */
const CRON_MAX_SEARCH_DAYS = 366 * 5;

/**
 * 解析一个 cron 字段为取值集合。
 *
 * `normalizeValue` 用于「同一语义两种写法」的归一（周日的 7 与 0）：必须在**逐值展开后**
 * 归一，不能先做字符串替换——`5-7` 会被替换成 `5-0`，于是 start > end 直接误报「超出范围」。
 * 这是本轮复核 P1-a 的现场：区间写法是 cron 最常见的写法之一，误拒等于功能不可用。
 */
function parseCronField(
  source: string,
  min: number,
  max: number,
  label: string,
  normalizeValue?: (value: number) => number,
): CronField {
  const values = new Set<number>();
  for (const part of source.split(',')) {
    const segment = part.trim();
    if (!segment) {
      throw validationError(`cron 的${label}字段有空段：${source}`);
    }
    const [rangePart, stepPart] = segment.split('/');
    let step = 1;
    if (stepPart !== undefined) {
      step = Number(stepPart);
      if (!Number.isInteger(step) || step <= 0) {
        throw validationError(`cron 的${label}字段步长非法：${segment}`);
      }
    }

    let start: number;
    let end: number;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const [rawStart, rawEnd] = rangePart.split('-');
      start = Number(rawStart);
      end = Number(rawEnd);
    } else {
      start = Number(rangePart);
      end = stepPart === undefined ? start : max;
    }
    if (!Number.isInteger(start) || !Number.isInteger(end)) {
      throw validationError(`cron 的${label}字段含非法数值：${segment}`);
    }
    if (start < min || end > max || start > end) {
      throw validationError(`cron 的${label}字段超出范围 ${min}-${max}：${segment}`);
    }
    for (let value = start; value <= end; value += step) {
      values.add(normalizeValue ? normalizeValue(value) : value);
    }
  }
  if (values.size === 0) {
    throw validationError(`cron 的${label}字段没有有效取值：${source}`);
  }
  return { min, max, values };
}

function parseCronSpec(expr: string): CronSpec {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw validationError(
      `cron 必须是标准 5 段（分 时 日 月 周），不支持秒字段，当前 ${fields.length} 段：${expr}`,
    );
  }
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  // 周字段按 0-7 接受（周日可写 0 或 7），展开后统一归一到 0-6。
  const dayOfWeek = parseCronField(dowRaw, 0, 7, '周', (value) => (value === 7 ? 0 : value));
  return {
    minute: parseCronField(minuteRaw, 0, 59, '分'),
    hour: parseCronField(hourRaw, 0, 23, '时'),
    dayOfMonth: parseCronField(domRaw, 1, 31, '日'),
    month: parseCronField(monthRaw, 1, 12, '月'),
    dayOfWeek,
    domRestricted: domRaw !== '*',
    dowRestricted: dowRaw !== '*',
  };
}

/**
 * 下一次触发时间（本地墙钟，ISO 字符串）。找不到（如 2 月 31 日）返回 null。
 *
 * 用户口径是「我的本地时间」——cron 表达式本来就按墙钟写，所以按本地时间匹配，
 * 不转 UTC（转了就变成「北京时间 9 点写成 1 点」的经典坑）。
 */
export function nextCronFireAt(expr: string, fromMs: number, clock?: ClockPort): string | null {
  const spec = parseCronSpec(expr);
  const base = clock ? new Date(clock.nowMs()) : new Date(fromMs);
  // 从下一分钟整点开始找：同一分钟的多次调用不该重复触发。
  const start = new Date(base.getTime());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);

  const matchesDay = (date: Date): boolean => {
    if (!spec.month.values.has(date.getMonth() + 1)) return false;
    const domHit = spec.dayOfMonth.values.has(date.getDate());
    const dowHit = spec.dayOfWeek.values.has(date.getDay());
    if (spec.domRestricted && spec.dowRestricted) return domHit || dowHit;
    return domHit && dowHit;
  };

  for (let offset = 0; offset <= CRON_MAX_SEARCH_DAYS; offset += 1) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset);
    if (!matchesDay(day)) continue;
    const isFirstDay = offset === 0;
    for (const hour of [...spec.hour.values].sort((a, b) => a - b)) {
      if (isFirstDay && hour < start.getHours()) continue;
      for (const minute of [...spec.minute.values].sort((a, b) => a - b)) {
        if (isFirstDay && hour === start.getHours() && minute < start.getMinutes()) continue;
        const fireAt = new Date(
          day.getFullYear(),
          day.getMonth(),
          day.getDate(),
          hour,
          minute,
          0,
          0,
        );
        return fireAt.toISOString();
      }
    }
  }
  return null;
}

/**
 * 仅校验表达式是否合法（不找触发点）。
 *
 * 与 `nextCronFireAt` 的分工：后者是排程路径（解析失败会抛具体错误，这里不必重复），
 * 这个纯布尔判定给「先验一遍再决定要不要问用户」这类调用方用，也是 cron 解析的
 * 独立可测入口（非法分段/越界/步长各有一条断言钉着）。
 */
export function isValidCronExpr(expr: string): boolean {
  try {
    parseCronSpec(expr);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 运行入口

function requirePorts(runtime: TeamToolRuntime, toolName: string): TeamToolPorts {
  if (!runtime.ports) {
    throw unsupported(`团队工具（${toolName}）：当前宿主未接入团队能力`);
  }
  return runtime.ports;
}

export async function runTeamTool(
  runtime: TeamToolRuntime,
  name: string,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const ports = requirePorts(runtime, name);
  const member = ports.resolveMemberContext(context.sessionId);

  if (!member) {
    if (name !== 'team') {
      throw unsupported(
        `团队工具（${name}）只对团队成员开放：当前会话不在任何团队里`,
        'not_a_team_member',
      );
    }
    const args = asObject(rawArgs, name);
    return await runPreTeamAction(runtime, context, args);
  }

  // 第二道防线：schema 已被裁掉不代表硬调不会进来。
  const denial = explainTeamToolDenial(member, name);
  if (denial) {
    throw teamToolDenied(denial, 'team_tool_not_allowed_for_role');
  }

  const args = asObject(rawArgs, name);
  switch (name) {
    case 'team':
      return await runTeamManageTool(runtime, member, args, context);
    case 'post_message':
      return runPostMessageTool(ports, member, args);
    case 'read_board':
      return runReadBoardTool(ports, member, args);
    case 'team_wait':
      return await runTeamWaitTool(ports, member, args, runtime.clock ?? systemClock);
    case 'send_message':
      return runSendMessageTool(ports, member, args);
    case 'schedule':
      return runScheduleTool(ports, member, args, runtime.clock ?? systemClock);
    default:
      throw validationError(`未知团队工具：${name}`);
  }
}

// ---------------------------------------------------------------- team（管理）

function requireCoordinatorOrHelper(member: TeamToolMemberContext, action: string): void {
  if (member.role === 'coordinator') return;
  if (member.role === 'executor' && member.enableSubagent) return;
  throw teamToolDenied(
    `当前角色（${roleLabel(member.role)}）不能执行 team ${action}：拉人与管人只归协调员，执行员需开启「自拉帮手」且只能管自己拉起的帮手。`,
    'team_manage_not_allowed_for_role',
  );
}

function findMemberByName(status: TeamStatus, name: string): TeamMember {
  const target = status.members.find((item) => item.name === name);
  if (!target) {
    const roster = status.members.map((item) => item.name).join('、') || '（空）';
    throw validationError(`队内没有成员「${name}」。当前花名册：${roster}`);
  }
  return target;
}

function assertCanManageTarget(member: TeamToolMemberContext, target: TeamMember): void {
  if (member.role === 'coordinator') return;
  if (target.spawnedByMemberId !== member.memberId) {
    throw teamToolDenied(
      `成员「${member.memberName}」只能管理自己拉起的帮手；「${target.name}」不是它拉起的。`,
      'team_manage_target_not_owned',
    );
  }
}

interface AddPlanItem {
  name: string;
  brief: string;
}

/**
 * 把 n / tasks 展开成逐名成员清单。
 *
 * 命名口径（与产品 @mention 语义一致）：只要用了 n 或 tasks 就是「成组拉员」，
 * 名字一律派生 `<name>-1..<name>-k`——`@name` 叫整组、`@name-1` 叫单个。
 * 单次普通拉员（既无 n 也无 tasks）保留原名，`@name` 直接叫它。
 */
export function planAddMembers(args: Record<string, unknown>): AddPlanItem[] {
  const rawName = readString(args, ['name']);
  if (!rawName) {
    throw validationError('team add 需要 name（花名册基础名）');
  }
  const baseName = assertMemberName(rawName, 'name');
  const sharedBrief = readString(args, ['brief']);
  const n = readPositiveInt(args, ['n']);
  const rawTasks = args.tasks;

  let tasks: string[] | null = null;
  if (rawTasks !== undefined && rawTasks !== null) {
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
      throw validationError('team add 的 tasks 必须是非空字符串数组');
    }
    tasks = rawTasks.map((item, index) => {
      if (typeof item !== 'string' || item.trim().length === 0) {
        throw validationError(`team add 的 tasks[${index}] 必须是非空字符串`);
      }
      return item.trim();
    });
  }

  if (tasks !== null && n !== undefined) {
    throw validationError('team add 的 n 与 tasks 互斥，只能给一种');
  }

  // 单次普通拉员：保留原名（@name 直接叫它）
  if (tasks === null && n === undefined) {
    if (!sharedBrief) {
      throw validationError('team add 需要 brief（给新成员的首条任务）；批量时也可用 tasks 分别给');
    }
    return [{ name: baseName, brief: sharedBrief }];
  }

  // 批量：名字一律派生 <name>-1..<name>-k，每份带自己的 brief
  let briefs: string[];
  if (tasks !== null) {
    briefs = tasks;
  } else {
    const count = n ?? 1;
    if (count > 50) {
      throw validationError('team add 的 n 最多 50 份（无硬上限不等于无限拉人）');
    }
    if (!sharedBrief) {
      throw validationError('team add 批量拉员需要 brief（同名副本共用同一任务）');
    }
    briefs = Array.from({ length: count }, () => sharedBrief);
  }

  return briefs.map((brief, index) => ({
    name: `${baseName}-${index + 1}`,
    brief,
  }));
}

interface ParsedAddArgs {
  plan: AddPlanItem[];
  role: TeamMemberRole;
  workspaceMode: TeamWorkspaceMode;
  modelId: string | null;
  providerId?: string;
  profileId?: string;
  duty?: string;
  model?: CollaborationModelChoice;
  forkRaw: string | undefined;
  channels: string[] | undefined;
  enableWrite: boolean | undefined;
  enableMcp: boolean | undefined;
  enableSubagent: boolean | undefined;
}

function parseModelChoice(args: Record<string, unknown>): CollaborationModelChoice | undefined {
  const preference = readString(args, ['preference']);
  const raw = args.model;
  if (preference !== undefined) {
    if (preference !== 'fast-affordable') throw validationError('不支持的模型偏好');
    if (raw !== undefined || readString(args, ['provider_id', 'providerId'])) {
      throw validationError('模型偏好不能与精确模型同时指定');
    }
    return { preference };
  }
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const value = raw as Record<string, unknown>;
    if (value.preference === 'fast-affordable') return { preference: 'fast-affordable' };
    if (typeof value.providerId === 'string' && value.providerId.trim() &&
        typeof value.modelId === 'string' && value.modelId.trim()) {
      return { providerId: value.providerId.trim(), modelId: value.modelId.trim() };
    }
    throw validationError('model 必须包含 providerId 和 modelId，或有效的 preference');
  }
  const providerId = readString(args, ['provider_id', 'providerId']);
  const modelId = readString(args, ['model']);
  if (providerId && (!modelId || modelId === 'inherit')) throw validationError('指定供应商时必须指定模型');
  return providerId && modelId ? { providerId, modelId } : undefined;
}

function parseAddArgs(args: Record<string, unknown>): ParsedAddArgs {
  const plan = planAddMembers(args);
  const rawRole = readString(args, ['role']) ?? 'executor';
  if (!(TEAM_MEMBER_ROLES as readonly string[]).includes(rawRole)) {
    throw validationError(`非法成员角色：${rawRole}`);
  }
  const role = rawRole as TeamMemberRole;
  if (role === 'coordinator') {
    throw validationError('不能拉第二个协调员：协调员就是当前协调会话本身');
  }
  const workspaceRaw = readString(args, ['workspace']);
  if (workspaceRaw !== undefined && !(TEAM_WORKSPACE_MODES as readonly string[]).includes(workspaceRaw)) {
    throw validationError(`非法工作区模式：${workspaceRaw}（只能是 inherit/share/branch）`);
  }
  const workspaceMode = (workspaceRaw ?? 'inherit') as TeamWorkspaceMode;
  const model = parseModelChoice(args);
  const modelRaw = typeof args.model === 'string' ? readString(args, ['model']) : undefined;
  const modelId = modelRaw === undefined || modelRaw === 'inherit' ? null : modelRaw;
  const forkRaw = readString(args, ['fork']);

  const channelsRaw = args.channels;
  let channels: string[] | undefined;
  if (channelsRaw !== undefined) {
    if (!Array.isArray(channelsRaw) || !channelsRaw.every((item) => typeof item === 'string')) {
      throw validationError('team add 的 channels 必须是字符串数组');
    }
    channels = (channelsRaw as string[]).map((item) => item.trim()).filter((item) => item.length > 0);
  }

  return {
    plan,
    role,
    workspaceMode,
    modelId,
    providerId: readString(args, ['provider_id', 'providerId']),
    profileId: readString(args, ['profile_id', 'profileId']),
    duty: readString(args, ['duty']),
    model,
    forkRaw,
    channels,
    enableWrite: readBoolean(args, ['enable_write']),
    enableMcp: readBoolean(args, ['enable_mcp']),
    enableSubagent: readBoolean(args, ['enable_subagent']),
  };
}

function completeProfileAddArgs(ports: TeamToolPorts, sessionId: string, args: Record<string, unknown>): Record<string, unknown> {
  const profileId = readString(args, ['profile_id', 'profileId']);
  if (!profileId) return args;
  if (!ports.collaborationCatalog || ports.hasCollaborationLibrary?.() === false) {
    if (readString(args, ['name']) && readString(args, ['brief', 'task'])) return args;
    throw unsupported('宿主未接入协作目录');
  }
  const profile = ports.collaborationCatalog(sessionId).profiles.find((entry) => entry.assetId === profileId);
  if (!profile) throw validationError('子智能体不在当前会话的生效范围');
  return {
    ...args,
    name: readString(args, ['name']) ?? profile.name.trim().replace(/[\s@#]+/g, '-'),
    brief: readString(args, ['brief', 'task', 'duty']) ?? profile.description,
  };
}

interface TeamRosterCandidate {
  name: string;
  members: readonly TeamTemplateMember[];
  scope?: CollaborationScope;
  defaultReadonly?: boolean;
}

function describeScopeLabel(scope?: CollaborationScope): string {
  if (!scope || scope.kind === 'global') return '全局生效';
  return scope.projectIds.length > 0 ? `项目限定（${scope.projectIds.length} 个）` : '空项目范围';
}

function diffTeamRoster(
  saved: TeamTemplate | null,
  candidate: TeamRosterCandidate,
): string[] {
  const changes: string[] = [];
  if (!saved) return changes;
  if (saved.name !== candidate.name) changes.push(`队名：${saved.name} → ${candidate.name}`);
  const nextReadonly = candidate.defaultReadonly ?? false;
  if (saved.defaultReadonly !== nextReadonly) {
    changes.push(`全队默认只读：${saved.defaultReadonly ? '开启' : '关闭'} → ${nextReadonly ? '开启' : '关闭'}`);
  }
  const beforeScope = saved.scope ?? { kind: 'global' as const };
  const afterScope = candidate.scope ?? { kind: 'global' as const };
  if (JSON.stringify(beforeScope) !== JSON.stringify(afterScope)) {
    changes.push(`范围：${describeScopeLabel(beforeScope)} → ${describeScopeLabel(afterScope)}`);
  }
  const before = new Map(saved.members.map((seat) => [seat.name.trim(), seat]));
  const after = new Map(candidate.members.map((seat) => [seat.name.trim(), seat]));
  for (const [name, seat] of after) {
    const old = before.get(name);
    if (!old) {
      changes.push(`新增席位：${name}`);
      continue;
    }
    if ((old.duty ?? '') !== (seat.duty ?? '')) {
      changes.push(`「${name}」职责：${old.duty || '未填'} → ${seat.duty || '未填'}`);
    }
    if ((old.profileId ?? null) !== (seat.profileId ?? null)) {
      changes.push(
        `「${name}」档案引用：${old.profileId || '临时席位'} → ${seat.profileId || '临时席位'}`,
      );
    }
  }
  for (const name of before.keys()) {
    if (!after.has(name)) changes.push(`移除席位：${name}`);
  }
  return changes;
}

function collectTeamRosterGaps(
  catalog: CollaborationCatalog,
  saved: TeamTemplate | null,
  members: readonly TeamTemplateMember[],
): string[] {
  // 缺项：引用的档案必须在**当前项目**的生效范围里，否则装配时才会炸。
  const known = new Set<string>();
  for (const profile of catalog.profiles) {
    if (profile.assetId) known.add(profile.assetId);
    known.add(profile.slug);
  }
  const gaps: string[] = [];
  if (saved?.archivedAt) gaps.push(`队伍「${saved.name}」已归档，要先取消归档才能复用。`);
  for (const seat of members) {
    if (!seat.name.trim()) gaps.push('有席位没有名字，@ 点名会找不到人。');
    if (seat.profileId && !known.has(seat.profileId)) {
      gaps.push(`席位「${seat.name}」引用的档案（${seat.profileId}）不在当前项目的生效范围内。`);
    }
  }
  return gaps;
}

function analyzeTeamRosterState(
  ports: TeamToolPorts,
  context: ToolExecutionContext,
  args: Record<string, unknown>,
  member: TeamToolMemberContext | null,
  actionName: 'preview' | 'apply',
): {
  catalog: CollaborationCatalog;
  saved: TeamTemplate | null;
  runDraft: SaveTeamTemplateInput | null;
  draft: TeamRosterCandidate;
  gaps: string[];
  changes: string[];
} {
  if (!ports.collaborationCatalog) throw unsupported('宿主未接入协作目录');
  const catalog = ports.collaborationCatalog(context.sessionId);
  const templateId = readString(args, ['template_id', 'templateId']);
  const saved = templateId ? (catalog.teams.find((team) => team.id === templateId) ?? null) : null;
  if (templateId && !saved) {
    throw validationError(
      `没有找到这支已保存的队伍：${templateId}。它可能已被删除，或不在当前项目的生效范围内。`,
    );
  }
  const runDraft = member && ports.draftTeamRoster ? ports.draftTeamRoster(member.teamId) : null;
  if (!saved && !runDraft) {
    throw validationError(
      `team ${actionName} 需要 template_id（指向已保存队伍），或在已组建的团队里操作当前名单。`,
    );
  }
  const draft: TeamRosterCandidate = runDraft ?? {
    name: saved!.name,
    members: saved!.members,
    scope: saved!.scope,
    defaultReadonly: saved!.defaultReadonly,
  };
  const gaps = collectTeamRosterGaps(catalog, saved, draft.members);
  const changes = saved && runDraft ? diffTeamRoster(saved, runDraft) : [];
  return { catalog, saved, runDraft, draft, gaps, changes };
}

/**
 * 持久变更预览（`team(action:'preview')`）——**只读**，绝不写持久库。
 */
function runTeamPreview(
  ports: TeamToolPorts,
  context: ToolExecutionContext,
  args: Record<string, unknown>,
  member: TeamToolMemberContext | null,
): JsonValue {
  const { saved, runDraft, draft, gaps, changes } = analyzeTeamRosterState(
    ports,
    context,
    args,
    member,
    'preview',
  );
  return {
    ok: true,
    preview: toJsonValue({
      source: runDraft ? 'run' : 'saved',
      templateId: saved?.id ?? null,
      name: draft.name,
      scope: draft.scope ?? { kind: 'global' },
      revision: saved?.revision ?? null,
      defaultReadonly: draft.defaultReadonly ?? false,
      members: draft.members,
      gaps,
      changes,
    }),
    note: '这是预览，持久库没有改动。',
  };
}

function resolveApplyScope(
  ports: TeamToolPorts,
  sessionId: string,
  args: Record<string, unknown>,
  saved: TeamTemplate | null,
  runDraft: SaveTeamTemplateInput | null,
): CollaborationScope {
  const rawScope = readString(args, ['scope']);
  if (rawScope !== undefined && rawScope !== 'global' && rawScope !== 'project') {
    throw validationError('team apply 的 scope 只能是 global 或 project');
  }
  if (rawScope === 'global') return { kind: 'global' };
  if (rawScope === 'project') {
    const resolved =
      ports.resolveSessionScope?.(sessionId)
      ?? (runDraft?.scope?.kind === 'projects' && runDraft.scope.projectIds.length > 0 ? runDraft.scope : null);
    if (!resolved) {
      throw validationError('当前会话未关联已登记项目，无法保存为项目级队伍；可改用 scope: "global"。');
    }
    return resolved;
  }
  return saved?.scope ?? runDraft?.scope ?? { kind: 'global' };
}

/**
 * 持久变更提交（`team(action:'apply')`）：
 * 仅允许协调员在主会话调用；落盘前必经宿主 `askUserQuestions` 确认卡，
 * 点取消/超时/其他答案/缺少确认通道一律不写入持久库，只返草案。
 */
async function runTeamApply(
  runtime: TeamToolRuntime,
  context: ToolExecutionContext,
  args: Record<string, unknown>,
  member: TeamToolMemberContext | null,
): Promise<JsonValue> {
  if (member && member.role !== 'coordinator') {
    throw teamToolDenied(
      `当前角色（${roleLabel(member.role)}）不能提交持久团队变更：只有协调员可操作。`,
      'team_apply_coordinator_only',
    );
  }
  const ports = runtime.ports!;
  if (typeof ports.saveTeamRoster !== 'function') {
    throw unsupported('持久团队保存（宿主未接入 saveTeamRoster 能力）');
  }
  if (!member) {
    // 队外调用必须显式通过协调主会话门禁，禁止靠可选链静默跳过，防止 side/子会话越权弹确认卡。
    if (typeof ports.resolveSessionScope !== 'function') {
      throw unsupported('持久团队保存（宿主未接入主会话校验能力）');
    }
    ports.resolveSessionScope(context.sessionId);
  }

  const { catalog, saved, runDraft, draft, gaps } = analyzeTeamRosterState(
    ports,
    context,
    args,
    member,
    'apply',
  );
  if (saved?.builtin) {
    throw validationError('内置预设不能直接修改覆盖；请省略 template_id 另存为新的持久队伍。');
  }
  if (gaps.length > 0) {
    throw validationError(`提交持久团队前需先补齐以下缺项：${gaps.join('；')}`);
  }

  let expectedRevision: number | undefined;
  if (saved) {
    expectedRevision = readPositiveInt(args, ['expected_revision', 'expectedRevision']);
    if (expectedRevision === undefined) {
      throw validationError(
        `更新已有持久队伍「${saved.name}」必须传入 expected_revision（当前第 ${saved.revision ?? 1} 版）。请先用 preview 查看版本。`,
        'team_revision_required',
      );
    }
    const currentRevision = saved.revision ?? 1;
    if (expectedRevision !== currentRevision) {
      throw validationError(
        `队伍「${saved.name}」已被改动（你传入第 ${expectedRevision} 版，当前是第 ${currentRevision} 版）。请重新 preview 后再试。`,
        'team_revision_conflict',
      );
    }
  }

  const targetName = (readString(args, ['title', 'name']) ?? draft.name).trim();
  if (!targetName || targetName.length > 200) {
    throw validationError('持久队伍名称不能为空且不能超过 200 字符');
  }
  const scope = resolveApplyScope(ports, context.sessionId, args, saved, runDraft);
  const readonlyOverride = readBoolean(args, ['team_readonly', 'teamReadonly']);
  const defaultReadonly = readonlyOverride ?? draft.defaultReadonly ?? false;
  const members = draft.members.map((seat) => ({ ...seat }));

  // 弹确认卡前完成目标范围覆盖预检，避免用户点击「确认保存」后才被保存层拒绝。
  if (typeof ports.validateTeamRosterScope === 'function') {
    ports.validateTeamRosterScope(members, scope);
  } else {
    for (const seat of members) {
      if (!seat.profileId) continue;
      const profile = catalog.profiles.find(
        (item) => item.assetId === seat.profileId || item.slug === seat.profileId,
      );
      if (profile && !profile.builtin) {
        const memberScope: CollaborationScope =
          profile.assetScope ?? (profile.scope === 'global' ? { kind: 'global' } : { kind: 'projects', projectIds: [] });
        if (!scopeCovers(memberScope, scope)) {
          throw validationError(`「${seat.name}」的配置或生效范围不能覆盖这支队伍，请更换成员或调整范围`);
        }
      }
    }
  }

  const saveInput: SaveTeamTemplateInput = {
    ...(saved ? { id: saved.id, expectedRevision } : {}),
    name: targetName,
    members,
    defaultReadonly,
    scope,
  };

  if (typeof runtime.askUserQuestions !== 'function') {
    return {
      ok: false,
      applied: false,
      reason: 'confirmation_unavailable',
      draft: toJsonValue(saveInput),
      message: '当前宿主未提供交互确认通道，永久保存已暂停，仅保留草案。',
    };
  }

  const diffLines = diffTeamRoster(saved, {
    name: targetName,
    members,
    scope,
    defaultReadonly,
  });
  const memberLines =
    members.length > 0
      ? members.map((seat) => `${seat.name}（${roleLabel(seat.role)}${seat.duty ? ` · ${seat.duty}` : ''}）`).join('、')
      : '暂无成员';
  const previewText = [
    saved ? `操作：更新已有队伍（${saved.id}，第 ${saved.revision ?? 1} 版）` : '操作：新建持久队伍',
    `队名：${targetName}`,
    `范围：${describeScopeLabel(scope)}`,
    `只读：${defaultReadonly ? '开启' : '关闭'}`,
    `成员（${members.length} 人）：${memberLines}`,
    ...(diffLines.length > 0 ? ['差异：', ...diffLines.map((line) => `- ${line}`)] : []),
  ].join('\n');

  const question = saved
    ? `确认更新持久队伍「${targetName}」（第 ${saved.revision ?? 1} 版）？`
    : `确认将「${targetName}」保存为新的持久队伍？`;

  const confirmation = await runtime.askUserQuestions({
    sessionId: context.sessionId,
    turnId: context.turnId,
    callId: context.callId,
    signal: context.signal,
    questions: [
      {
        header: '保存持久团队',
        question,
        options: [
          {
            label: '确认保存',
            description: '确认以上队伍名称、范围与成员配置，写入本地持久团队库',
            preview: previewText,
          },
          {
            label: '取消保存',
            description: '取消本次写入，本地持久团队库保持不变',
          },
        ],
      },
    ],
  });

  if (confirmation.cancelled || confirmation.answers[question] !== '确认保存') {
    return {
      ok: false,
      applied: false,
      cancelled: true,
      reason: confirmation.cancelled ? 'cancelled' : 'rejected',
      draft: toJsonValue(saveInput),
      message: '用户未确认本次持久保存，持久库没有任何改动。',
    };
  }

  const savedTeam = ports.saveTeamRoster(saveInput);
  return {
    ok: true,
    applied: true,
    id: savedTeam.id,
    revision: savedTeam.revision ?? 1,
    team: toJsonValue(savedTeam),
    message: `已保存持久队伍「${savedTeam.name}」（第 ${savedTeam.revision ?? 1} 版）。`,
  };
}

/** 未建队会话调用 `team`：仅放行 `create` 与自动先建队再拉员的 `add`。 */
async function runPreTeamAction(
  runtime: TeamToolRuntime,
  context: ToolExecutionContext,
  args: Record<string, unknown>,
): Promise<JsonValue> {
  const ports = runtime.ports!;
  const action = readString(args, ['action']);
  if (!action) {
    throw validationError('team 需要 action');
  }
  if (action === 'list_saved') {
    if (!ports.collaborationCatalog) throw unsupported('宿主未接入协作目录');
    return { ok: true, catalog: toJsonValue(ports.collaborationCatalog(context.sessionId)) };
  }
  if (action === 'use_roster') {
    if (!ports.collaborationStart) throw unsupported('宿主未接入团队复用');
    const templateId = readString(args, ['template_id', 'templateId']);
    if (!templateId) throw validationError('team use_roster 需要 template_id');
    const model = parseModelChoice(args);
    const result = await ports.collaborationStart({
      requestId: readString(args, ['request_id', 'requestId']) ?? context.callId,
      sessionId: context.sessionId,
      selection: { kind: 'team', title: readString(args, ['title']) ?? '团队', templateId, ...(model ? { model } : {}) },
    });
    return { ok: result.status === 'ready', result: toJsonValue(result) };
  }
  if (action === 'preview') {
    return runTeamPreview(ports, context, args, null);
  }
  if (action === 'apply') {
    return await runTeamApply(runtime, context, args, null);
  }
  if (action !== 'create' && action !== 'add') {
    throw teamToolDenied(
      `当前会话尚未组建团队，无法执行 team ${action}。请先调用 team(action: "create") 建队，或直接调用 team(action: "add") 自动先建队再拉员。`,
      'team_not_created',
    );
  }
  if (typeof ports.createTeam !== 'function') {
    throw unsupported('团队工具（team）：当前宿主未接入对话建队能力', 'not_a_team_member');
  }
  if (typeof ports.canCreateTeam === 'function' && !ports.canCreateTeam(context.sessionId)) {
    throw teamToolDenied(
      '当前会话不是主会话或已有未归档团队，不能在此创建团队。',
      'cannot_create_team',
    );
  }

  // action === 'add' 先校验拉员参数，避免参数错误却留下空团队。
  if (action === 'add') {
    args = completeProfileAddArgs(ports, context.sessionId, args);
    parseAddArgs(args);
  }

  const title = (readString(args, ['title']) ?? '团队').slice(0, 200);
  const templateId = readString(args, ['template_id', 'templateId']);
  const teamReadonly = readBoolean(args, ['team_readonly', 'teamReadonly']);
  if (action === 'create' && templateId && ports.collaborationStart && ports.hasCollaborationLibrary?.() !== false) {
    const model = parseModelChoice(args);
    const result = await ports.collaborationStart({
      requestId: readString(args, ['request_id', 'requestId']) ?? context.callId,
      sessionId: context.sessionId,
      selection: { kind: 'team', title, templateId, ...(model ? { model } : {}) },
    });
    return { ok: result.status === 'ready', result: toJsonValue(result) };
  }
  const team = ports.createTeam({
    coordinatorSessionId: context.sessionId,
    title,
    ...(teamReadonly !== undefined ? { teamReadonly } : {}),
    ...(templateId !== undefined ? { templateId } : {}),
  });

  if (action === 'create') {
    let membersSummary: Array<{ id: string; name: string; role: TeamMemberRole; state: string }> = [];
    try {
      membersSummary = ports.getStatus(team.id).members.map((m) => ({
        id: m.id,
        name: m.name,
        role: m.role,
        state: m.state,
      }));
    } catch {
      // 兼容简化端口 stub
    }
    return {
      ok: true,
      created: true,
      team: toJsonValue(team),
      members: toJsonValue(membersSummary),
      message: `团队「${team.title}」已创建，当前会话已成为协调员。`,
    };
  }

  const coordinatorMember = ports.resolveMemberContext(context.sessionId);
  if (!coordinatorMember) {
    throw validationError('建队后未解析到协调员上下文，无法继续拉员');
  }
  const addOutcome = (await runTeamManageTool(runtime, coordinatorMember, args, context)) as JsonObject;
  return {
    ...addOutcome,
    teamCreated: true,
    teamId: coordinatorMember.teamId,
    teamTitle: coordinatorMember.teamTitle,
  };
}

async function runTeamManageTool(
  runtime: TeamToolRuntime,
  member: TeamToolMemberContext,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const ports = runtime.ports!;
  const sessionId = context.sessionId;
  const action = readString(args, ['action']);
  if (!action) {
    throw validationError('team 需要 action');
  }

  if (action === 'list_saved') {
    if (member.role !== 'coordinator') {
      throw teamToolDenied(
        `当前角色（${roleLabel(member.role)}）不能浏览持久团队目录：仅协调员可用。`,
        'team_catalog_coordinator_only',
      );
    }
    if (!ports.collaborationCatalog) throw unsupported('宿主未接入协作目录');
    return { ok: true, catalog: toJsonValue(ports.collaborationCatalog(sessionId)) };
  }
  if (action === 'preview') {
    if (member.role !== 'coordinator') {
      throw teamToolDenied(
        `当前角色（${roleLabel(member.role)}）不能预览持久团队变更：仅协调员可用。`,
        'team_preview_coordinator_only',
      );
    }
    return runTeamPreview(ports, context, args, member);
  }
  if (action === 'apply') {
    return await runTeamApply(runtime, context, args, member);
  }
  if (action === 'use_roster') {
    if (member.role !== 'coordinator') {
      throw teamToolDenied(
        `当前角色（${roleLabel(member.role)}）不能启用持久团队：仅协调员可用。`,
        'team_roster_coordinator_only',
      );
    }
    throw validationError(
      `当前会话已在团队「${member.teamTitle}」（teamId=${member.teamId}）中，不能直接启用另一支持久队伍；请先结束当前团队或新开会话。`,
    );
  }

  if (action === 'create') {
    throw validationError(
      `当前会话已在团队「${member.teamTitle}」（teamId=${member.teamId}）中，无需重复建队；请直接用 action="add" 拉成员或 action="status" 查看状态。`,
    );
  }

  if (action === 'status') {
    return { ok: true, status: toJsonValue(ports.getStatus(member.teamId)) };
  }
  if (action === 'promote_team') {
    if (member.role !== 'coordinator') throw teamToolDenied('只有协调员可以预览保存团队草稿。', 'team_promote_coordinator_only');
    if (!ports.draftTeamRoster) throw unsupported('宿主未接入团队草稿');
    return { ok: true, draft: toJsonValue(ports.draftTeamRoster(member.teamId)) };
  }

  if (action === 'models') {
    if (typeof ports.listModels !== 'function') {
      throw unsupported('team models：宿主未提供模型清单能力');
    }
    const models = ports.listModels();
    return {
      ok: true,
      models: toJsonValue(models),
      ...(models.length === 0
        ? { note: '当前没有可分配模型；不传 model 的成员会继承协调会话的模型。' }
        : {}),
    };
  }

  if (action === 'add') {
    requireCoordinatorOrHelper(member, 'add');
    if (member.role === 'coordinator') args = completeProfileAddArgs(ports, sessionId, args);
    const parsed = parseAddArgs(args);

    let forkMemberId: string | null = null;
    if (parsed.forkRaw !== undefined) {
      const status = ports.getStatus(member.teamId);
      forkMemberId = findMemberByName(status, parsed.forkRaw).id;
    }

    const created: TeamMember[] = [];
    const failures: Array<{ name: string; message: string }> = [];
    // 施动者只在「成员自己拉帮手」时才是它；协调员拉的人没有 spawner（归协调员直管）。
    const spawnedByMemberId = member.role === 'coordinator' ? null : member.memberId;
    for (const item of parsed.plan) {
      try {
        const createdMember = await ports.addMember({
          teamId: member.teamId,
          name: item.name,
          brief: item.brief,
          role: parsed.role,
          modelId: parsed.modelId,
          ...(parsed.providerId ? { providerId: parsed.providerId } : {}),
          ...(parsed.profileId ? { profileId: parsed.profileId } : {}),
          ...(parsed.duty ? { duty: parsed.duty } : {}),
          ...(parsed.model ? { model: parsed.model } : {}),
          forkMemberId,
          workspaceMode: parsed.workspaceMode,
          enableWrite: parsed.enableWrite,
          enableMcp: parsed.enableMcp,
          enableSubagent: parsed.enableSubagent,
          channels: parsed.channels,
          spawnedByMemberId,
        });
        created.push(createdMember);
      } catch (err) {
        failures.push({
          name: item.name,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (created.length === 0 && failures.length > 0) {
      throw validationError(
        `拉员全部失败：${failures.map((f) => `${f.name}（${f.message}）`).join('；')}`,
      );
    }
    return {
      ok: true,
      added: toJsonValue(created.map((item) => ({ id: item.id, name: item.name, role: item.role }))),
      ...(failures.length > 0 ? { failures: toJsonValue(failures) } : {}),
      note:
        parsed.plan.length > 1
          ? `已按组拉员：@${readString(args, ['name']) ?? ''} 叫整组，@<名>-1 叫单个。`
          : '成员已就位并收到首条任务留言，随后自行开工。',
    };
  }

  if (action === 'model' || action === 'set_model' || action === 'kill') {
    requireCoordinatorOrHelper(member, action);
    const targetName = readString(args, ['member', 'name']);
    if (!targetName) {
      throw validationError(`team ${action} 需要 member（目标成员名）`);
    }
    const status = ports.getStatus(member.teamId);
    const target = findMemberByName(status, targetName);
    assertCanManageTarget(member, target);

    if (action === 'model' || action === 'set_model') {
      const choice = parseModelChoice(args);
      const rawModel = typeof args.model === 'string' ? readString(args, ['model']) : undefined;
      const modelId = rawModel === undefined || rawModel === 'inherit' ? null : rawModel;
      const updated = ports.setMemberModel({
        teamId: member.teamId,
        memberId: target.id,
        modelId,
        ...(choice ? { model: choice } : {}),
        ...(readString(args, ['provider_id', 'providerId']) ? { providerId: readString(args, ['provider_id', 'providerId']) } : {}),
      });
      // 回执必须与真实发生的动作一致：模糊偏好时 modelId 同样是 null，
      // 但它选的是「最便宜的可比模型」，不是「继承协调会话」。
      const message = choice && 'preference' in choice
        ? '已按当前可比较的价格挑选模型（下一轮生效，历史保留）。'
        : modelId === null
          ? '已切回继承协调会话的模型（下一轮生效，历史保留）。'
          : `已热切到 ${modelId}（下一轮生效，历史保留）。`;
      return {
        ok: true,
        member: toJsonValue({ id: updated.id, name: updated.name, modelId: updated.modelId }),
        message,
      };
    }

    if (target.id === member.memberId) {
      throw validationError('不能终止自己：要收工请留言 @协调员 并结束本轮。');
    }
    const outcome = ports.killMember({ teamId: member.teamId, memberId: target.id });
    return {
      ok: true,
      killed: outcome.killed,
      memberName: outcome.memberName,
      releasedWorkspace: outcome.releasedWorkspace,
      message: outcome.killed
        ? `已永久终止「${outcome.memberName}」${outcome.releasedWorkspace ? `，副本已清理：${outcome.releasedWorkspace}` : ''}。`
        : `「${outcome.memberName}」未被终止（已结束或不存在）。`,
    };
  }

  if (action === 'title') {
    if (member.role !== 'coordinator') {
      throw teamToolDenied('只有协调员可以改队名。', 'team_title_coordinator_only');
    }
    const title = readString(args, ['title']);
    if (!title) {
      throw validationError('team title 需要 title');
    }
    const team = ports.setTitle({ teamId: member.teamId, title: title.slice(0, 200) });
    return { ok: true, title: team.title };
  }

  if (action === 'channel') {
    if (member.role !== 'coordinator') {
      throw teamToolDenied('只有协调员可以建频道。', 'team_channel_coordinator_only');
    }
    const channelName = readString(args, ['channel', 'name']);
    if (!channelName) {
      throw validationError('team channel 需要 channel（频道名）');
    }
    if (channelName === TEAM_DEFAULT_CHANNEL) {
      throw validationError('main 频道已存在，无需创建。');
    }
    const channelsRaw = args.members;
    let members: string[] = [];
    if (channelsRaw !== undefined) {
      if (!Array.isArray(channelsRaw) || !channelsRaw.every((item) => typeof item === 'string')) {
        throw validationError('team channel 的 members 必须是字符串数组');
      }
      members = (channelsRaw as string[]).map((item) => item.trim()).filter((item) => item.length > 0);
    }
    const created = ports.createChannel({
      teamId: member.teamId,
      name: channelName,
      members,
      createdBy: member.memberName,
    });
    return {
      ok: true,
      channel: toJsonValue({ name: created.name, members: created.members }),
      message: members.length === 0 ? '频道已创建（全队可见）。' : `频道已创建，仅 ${members.join('、')} 可见。`,
    };
  }

  throw validationError(
    `team 不支持 action=${action}（可用：create/status/models/add/model/set_model/list_saved/use_roster/preview/apply/promote_team/kill/title/channel）`,
  );
}

// ---------------------------------------------------------------- post_message / send_message

function runPostMessageTool(
  ports: TeamToolPorts,
  member: TeamToolMemberContext,
  args: Record<string, unknown>,
): JsonValue {
  const text = readString(args, ['text']);
  if (!text) {
    throw validationError('post_message 需要 text');
  }
  if (text.length > TEAM_MESSAGE_TEXT_MAX) {
    throw validationError(`留言正文不能超过 ${TEAM_MESSAGE_TEXT_MAX} 字符（当前 ${text.length}）`);
  }
  const dmToRaw = readString(args, ['dm_to', 'dmTo']);
  const channelRaw = readString(args, ['channel']);

  let dmTo: string | null = null;
  if (dmToRaw !== undefined) {
    dmTo = assertMemberName(dmToRaw, 'dm_to');
    if (dmTo === member.memberName) {
      throw validationError('不要私聊自己：要记事请直接用 post_message 发到频道。');
    }
    const status = ports.getStatus(member.teamId);
    findMemberByName(status, dmTo);
  }

  const posted = ports.postMessage({
    teamId: member.teamId,
    sender: member.memberName,
    text,
    ...(channelRaw !== undefined && dmTo === null ? { channel: channelRaw } : {}),
    dmTo,
  });

  const mentioned = posted.mentions.filter((name) => name !== member.memberName);
  return {
    ok: true,
    seq: posted.seq,
    channel: posted.channel,
    kind: posted.kind,
    dmTo: posted.dmTo,
    mentions: toJsonValue(mentioned),
    ...(mentioned.length === 0
      ? {
          note:
            '这条留言没有 @任何人：没人会被唤醒。要让人接手，请用 @成员名 或 @all 明说收件人。',
        }
      : {}),
  };
}

function runSendMessageTool(
  ports: TeamToolPorts,
  member: TeamToolMemberContext,
  args: Record<string, unknown>,
): JsonValue {
  const to = readString(args, ['to']);
  const text = readString(args, ['text']);
  if (!to) {
    throw validationError('send_message 需要 to（收件成员名）');
  }
  if (!text) {
    throw validationError('send_message 需要 text');
  }
  if (text.length > TEAM_MESSAGE_TEXT_MAX) {
    throw validationError(`私聊正文不能超过 ${TEAM_MESSAGE_TEXT_MAX} 字符（当前 ${text.length}）`);
  }
  const target = assertMemberName(to, 'to');
  if (target === member.memberName) {
    throw validationError('不要给自己发私聊。');
  }
  const status = ports.getStatus(member.teamId);
  findMemberByName(status, target);

  const posted = ports.postMessage({
    teamId: member.teamId,
    sender: member.memberName,
    text,
    dmTo: target,
  });
  return {
    ok: true,
    seq: posted.seq,
    to: target,
    message: `已私聊「${target}」并唤醒它。`,
  };
}

// ---------------------------------------------------------------- read_board

/**
 * 成员读板：优先走带查看者身份的通道。
 *
 * 为什么不能直接调 `ports.readBoard`：那个签名没有「谁在读」，实现只能 fail-closed 剔掉全部
 * 私聊——成员连**发给自己的**私聊都读不到。查看者过滤是隐私边界，必须由服务层按身份判，
 * 不能由工具层猜。
 */
function readBoardForMember(
  ports: TeamToolPorts,
  member: TeamToolMemberContext,
  input: TeamReadBoardInput,
): BoardMessage[] {
  if (typeof ports.readBoardAs === 'function') {
    return ports.readBoardAs(member, input);
  }
  // 宿主没实现带身份的读取：退回无 dm 的安全子集，并如实告知（不假装读全了）。
  return ports.readBoard(input);
}

function runReadBoardTool(
  ports: TeamToolPorts,
  member: TeamToolMemberContext,
  args: Record<string, unknown>,
): JsonValue {
  if (readBoolean(args, ['status']) === true) {
    const status = ports.getStatus(member.teamId);
    return {
      ok: true,
      status: toJsonValue(status),
      note: 'status=true 只返回花名册与状态，不含留言。要读留言请不带 status 或用 since 增量。',
    };
  }

  const rawSeqs = args.seqs;
  let seqs: number[] | undefined;
  if (rawSeqs !== undefined) {
    if (!Array.isArray(rawSeqs) || rawSeqs.length === 0) {
      throw validationError('read_board 的 seqs 必须是非空整数数组');
    }
    seqs = rawSeqs.map((item) => {
      if (typeof item !== 'number' || !Number.isInteger(item) || item <= 0) {
        throw validationError('read_board 的 seqs 只能是正整数');
      }
      return item;
    });
    if (seqs.length > 50) {
      throw validationError('read_board 的 seqs 一次最多 50 条');
    }
  }

  const since = readNonNegativeInt(args, ['since']);
  const limit = readPositiveInt(args, ['limit']);
  if (limit !== undefined && limit > 200) {
    throw validationError('read_board 的 limit 上限 200（更大的量请用 since 分页）');
  }
  const channel = readString(args, ['channel']);

  const messages = readBoardForMember(ports, member, {
    teamId: member.teamId,
    ...(seqs !== undefined ? { seqs } : {}),
    ...(seqs === undefined && since !== undefined ? { since } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(channel !== undefined ? { channel } : {}),
  });

  const headSeq = ports.getStatus(member.teamId).boardHeadSeq;
  const nextSince = messages.length > 0 ? messages[messages.length - 1]!.seq : (since ?? 0);
  return {
    ok: true,
    messages: toJsonValue(messages),
    headSeq,
    nextSince,
    ...(messages.length === 0
      ? { note: since !== undefined ? `seq ${since} 之后没有新留言。` : '留言板还是空的。' }
      : {}),
  };
}

// ---------------------------------------------------------------- team_wait

interface WaitCandidate {
  seq: number;
  sender: string;
  mentions: readonly string[];
  dmTo: string | null;
}

function wakesMember(message: WaitCandidate, memberName: string, mentionsOnly: boolean): boolean {
  if (message.dmTo !== null) {
    return message.dmTo === memberName;
  }
  if (!mentionsOnly) return true;
  return message.mentions.some((name) => name === 'all' || name === memberName);
}

async function runTeamWaitTool(
  ports: TeamToolPorts,
  member: TeamToolMemberContext,
  args: Record<string, unknown>,
  clock: ClockPort,
): Promise<JsonValue> {
  const since = readNonNegativeInt(args, ['since']);
  if (since === undefined) {
    throw validationError(
      'team_wait 需要 since：传你已读到的最大 seq（不知道就先用 read_board 读一次）。',
    );
  }
  const mentionsOnly = readBoolean(args, ['mentions_only', 'mentionsOnly']) ?? true;

  // 不该睡过正好发给自己的那条：先看 since 之后有没有已经该唤醒自己的留言。
  // 必须用带查看者身份的读取：走无身份的 fail-closed 通道会看不到发给自己的私聊，
  // 于是「明明有人私聊我」却照样睡下——正是它最该醒的那种情况。
  const pending = readBoardForMember(ports, member, {
    teamId: member.teamId,
    since,
    limit: 200,
  }).filter((message) => wakesMember(message, member.memberName, mentionsOnly));

  if (pending.length > 0) {
    return {
      ok: true,
      parked: false,
      kind: 'team_wait_pending',
      messages: toJsonValue(pending),
      note: `seq ${since} 之后已有 ${pending.length} 条需要你处理的留言，先处理完再睡。`,
    };
  }

  await ports.parkMember({
    teamId: member.teamId,
    memberId: member.memberId,
    since,
    mentionsOnly,
  });

  return {
    ok: true,
    kind: TEAM_WAIT_RESULT_KIND,
    parked: true,
    since,
    mentionsOnly,
    parkedAt: clock.nowIso(),
    message: mentionsOnly
      ? `本轮到此收尾，成员进入等待态（零租约、零消耗）。下一条 @${member.memberName} 或 @all 的留言会唤醒你。`
      : '本轮到此收尾，成员进入等待态（零租约、零消耗）。留言板出现任何新留言都会唤醒你。',
  };
}

// ---------------------------------------------------------------- schedule

/** `schedule` 参数解析后的落地计划（nextFireAt 已按当前时钟算好）。 */
interface SchedulePlan {
  kind: TeamTimerKind;
  durationSeconds: number | null;
  cronExpr: string | null;
  maxIterations: number | null;
  isDaemon: boolean;
  exactTiming: boolean;
  timerCondition: string | null;
  nextFireAt: string;
  /** 到点唤醒的成员名；undefined=协调员。 */
  target: string | undefined;
}

function parseScheduleArgs(args: Record<string, unknown>, clock: ClockPort): SchedulePlan {
  const duration = readPositiveInt(args, ['duration_seconds', 'DurationSeconds', 'durationSeconds']);
  const cronExpr = readString(args, ['cron', 'cron_expr', 'CronExpression', 'cronExpression']);
  if (duration !== undefined && cronExpr !== undefined) {
    throw validationError('schedule 的 duration_seconds 与 cron 互斥：一次性还是周期，只能选一种');
  }
  if (duration === undefined && cronExpr === undefined) {
    throw validationError('schedule 需要 duration_seconds（一次性）或 cron（5 段周期表达式）之一');
  }

  const maxIterations = readPositiveInt(args, ['max_iterations', 'MaxIterations', 'maxIterations']);
  const isDaemonExplicit = readBoolean(args, ['is_daemon', 'IsDaemon', 'isDaemon']);
  const exactTiming = readBoolean(args, ['exact_timing', 'ExactTiming', 'exactTiming']) ?? false;
  const timerCondition = readString(args, ['timer_condition', 'TimerCondition', 'timerCondition']);
  const target = readString(args, ['target', 'to']);

  if (duration !== undefined) {
    if (maxIterations !== undefined) {
      throw validationError('schedule：max_iterations 只对 cron 有效');
    }
    // only 校验「显式给了」的情况：默认值不是用户意图，不该被当成误用拦下来。
    if (isDaemonExplicit !== undefined) {
      throw validationError('schedule：is_daemon 只对 cron 有效');
    }
    if (exactTiming) {
      throw validationError('schedule：exact_timing 只对 cron 有效');
    }
    const fireAt = new Date(clock.nowMs() + duration * 1000).toISOString();
    return {
      kind: 'once',
      durationSeconds: duration,
      cronExpr: null,
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: timerCondition ?? 'never',
      nextFireAt: fireAt,
      target,
    };
  }

  if (timerCondition !== undefined) {
    throw validationError('schedule：timer_condition 只对一次性定时器有效');
  }
  // `is_daemon` 的语义是「任务收口后是否继续常驻」，**不是**「周期性还是一发」。
  // 本批还没有「任务收口」事件源，cron 一律按表达式续排、何时终结只看 max_iterations
  // 仅原样透传该字段，不让其影响当前排程结果。
  const isDaemon = isDaemonExplicit ?? false;
  const expr = cronExpr!;
  // nextCronFireAt 内部会先解析表达式：段数/范围/步长错误在那里就抛出具体的
  // VALIDATION_ERROR，不需要在调用前再跑一遍校验（重复校验只会让报错顺序变模糊）。
  const nextFireAt = nextCronFireAt(expr, clock.nowMs(), clock);
  if (nextFireAt === null) {
    throw validationError(`cron 表达式在 5 年内没有触发点，无法排程：${expr}`);
  }
  return {
    kind: 'cron',
    durationSeconds: null,
    cronExpr: expr,
    maxIterations: maxIterations ?? null,
    isDaemon,
    exactTiming,
    timerCondition: null,
    nextFireAt,
    target,
  };
}

function runScheduleTool(
  ports: TeamToolPorts,
  member: TeamToolMemberContext,
  args: Record<string, unknown>,
  clock: ClockPort,
): JsonValue {
  const plan = parseScheduleArgs(args, clock);

  let targetMemberId: string | null = null;
  if (plan.target !== undefined) {
    const targetName = assertMemberName(plan.target, 'target');
    const status = ports.getStatus(member.teamId);
    targetMemberId = findMemberByName(status, targetName).name;
  }

  const timer = ports.scheduleTimer({
    teamId: member.teamId,
    targetMemberId,
    kind: plan.kind,
    durationSeconds: plan.durationSeconds,
    cronExpr: plan.cronExpr,
    maxIterations: plan.maxIterations,
    isDaemon: plan.isDaemon,
    exactTiming: plan.exactTiming,
    timerCondition: plan.timerCondition,
    nextFireAt: plan.nextFireAt,
  });

  return {
    ok: true,
    timer: toJsonValue(timer),
    message:
      plan.kind === 'once'
        ? `一次性定时器已排程：${plan.durationSeconds} 秒后唤醒${targetMemberId ?? '协调员'}（${plan.nextFireAt}）。`
        : `周期定时器已排程：cron「${plan.cronExpr}」，下次 ${plan.nextFireAt}${plan.maxIterations ? `，最多 ${plan.maxIterations} 次` : ''}。`,
  };
}
