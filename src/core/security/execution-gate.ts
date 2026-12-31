import { t } from '../../shared/i18n/index.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ApprovalActionType, ApprovalRequest, PermissionGrantRequest, Session, SessionPathGrant } from '../../shared/contracts.js';
export type { SessionPathGrant } from '../../shared/contracts.js';
import { createApprovalActionIdentity, verifyApprovalBinding } from '../approval.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import { CoreError, approvalDenied, approvalMismatch, validationError } from '../errors.js';
import type { StoragePort } from '../ports.js';
import { isTurnPlanning } from '../session/turn-plan-policy.js';
import type { RequestApprovalInput, RequestApprovalOutcome } from '../session-service.js';
import {
  anchorGrantRoot,
  classifyPathTier,
  evaluatePath,
  findPermanentExternalRoot,
  normalizeWindowsPosixDrivePath,
  isProhibitedGrantRoot,
  isSameOrSubPathCanonical,
  resolvePeerInputPath,
  type GrantAccess,
  type PathEvaluation,
  type PathPolicyConfig,
  type PathTier,
  type PeerWorkspaceEntry,
} from './path-guard.js';
import {
  isDestructiveShrink,
  judgeSmartWrite,
  type SmartVerdictResult,
  type SmartWriteCandidate,
} from './smart-approval.js';
import { isSmartReadonlyCommand } from './command-whitelist.js';
import { redactCredentialUrls, redactSensitiveText } from './redactor.js';
import { looksHighEntropy, SENSITIVE_NAME } from './credential-policy.js';

export const DEFAULT_MAX_AUTO_EDIT_FILE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_AUTO_EDIT_PER_TURN = 20;
/** 与写文件审批同一预览标记，ApprovalBanner 据此拆出预览块（见 file-tools.ts UX-22）。 */
const MCP_PREVIEW_MARKER = '\n\n---FILE_PREVIEW---\n';
const MAX_MCP_PREVIEW_KEYS = 20;
const MAX_MCP_PREVIEW_VALUE_CHARS = 120;
const MAX_MCP_PREVIEW_TOTAL_CHARS = 1_500;
const MAX_MCP_PREVIEW_ARRAY_ITEMS = 5;
const MAX_MCP_PREVIEW_OBJECT_KEYS = 6;
const MAX_MCP_PREVIEW_DEPTH = 2;

function cleanInvisibleChars(text: string): string {
  return text
    .replace(/[\p{Cc}\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/gu, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function sanitizeMcpPreviewKey(key: string): string {
  const cleaned = cleanInvisibleChars(key);
  const redacted = redactSensitiveText(redactCredentialUrls(cleaned), { redactEnvAssignments: true }).text;
  const chars = [...redacted];
  return chars.length > 80 ? `${chars.slice(0, 79).join('')}…` : redacted;
}

function redactMcpPreviewString(raw: string): string {
  let text = redactSensitiveText(redactCredentialUrls(raw), { redactEnvAssignments: true }).text;
  // 先测整串（覆盖末尾带 = 等结构），再按分隔符切片逐段排查高熵密钥，避免普通键名漏出明文凭证
  if (looksHighEntropy(text)) {
    text = '[REDACTED]';
  } else {
    text = text.replace(/[^\s=:&/\\,;]+/g, (tok) => (looksHighEntropy(tok) ? '[REDACTED]' : tok));
  }
  const normalized = cleanInvisibleChars(text);
  const chars = [...normalized];
  if (chars.length > MAX_MCP_PREVIEW_VALUE_CHARS) {
    return `${chars.slice(0, MAX_MCP_PREVIEW_VALUE_CHARS).join('')}…（共 ${chars.length} 字）`;
  }
  return normalized;
}

function formatMcpPreviewValue(value: unknown, depth: number): string {
  if (typeof value === 'string') return redactMcpPreviewString(value);
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (value === null || value === undefined) return '空';
  if (Array.isArray(value)) {
    if (depth > MAX_MCP_PREVIEW_DEPTH) return `列表（${value.length} 项）`;
    if (value.length === 0) return '[]';
    const items = value.slice(0, MAX_MCP_PREVIEW_ARRAY_ITEMS).map((item) => formatMcpPreviewValue(item, depth + 1));
    if (value.length > MAX_MCP_PREVIEW_ARRAY_ITEMS) items.push(`…共 ${value.length} 项`);
    return `[${items.join(', ')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (depth > MAX_MCP_PREVIEW_DEPTH) return `对象（${entries.length} 项）`;
    if (entries.length === 0) return '{}';
    const pairs = entries.slice(0, MAX_MCP_PREVIEW_OBJECT_KEYS).map(([k, v]) => {
      const safeKey = sanitizeMcpPreviewKey(k);
      const safeVal = SENSITIVE_NAME.test(k) || SENSITIVE_NAME.test(safeKey)
        ? '[REDACTED]'
        : formatMcpPreviewValue(v, depth + 1);
      return `${safeKey}: ${safeVal}`;
    });
    if (entries.length > MAX_MCP_PREVIEW_OBJECT_KEYS) pairs.push(`…共 ${entries.length} 项`);
    return `{ ${pairs.join(', ')} }`;
  }
  return String(value);
}

/**
 * 外部工具审批卡上的脱敏参数短预览（设计裁决 A1）：
 * 既让用户看清将发给外部服务器的非敏感关键参数，又对敏感键名、口令连接串与高熵随机串严格遮罩并限制长度。
 * 审批绑定仍用完整参数的哈希，与预览无关。
 */
function buildMcpArgumentsPreview(argumentsJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return '（参数无法预览）';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '（参数无法预览）';
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (!entries.length) return '（无参数）';
  const lines = entries.slice(0, MAX_MCP_PREVIEW_KEYS).map(([key, value]) => {
    const safeKey = sanitizeMcpPreviewKey(key);
    const safeVal = SENSITIVE_NAME.test(key) || SENSITIVE_NAME.test(safeKey)
      ? '[REDACTED]'
      : formatMcpPreviewValue(value, 1);
    return `${safeKey}：${safeVal}`;
  });
  const omittedSuffix = '…（其余参数已省略）';
  if (entries.length > MAX_MCP_PREVIEW_KEYS) {
    lines.push(omittedSuffix);
  }
  const joined = lines.join('\n');
  const chars = [...joined];
  if (chars.length > MAX_MCP_PREVIEW_TOTAL_CHARS) {
    const headLimit = Math.max(0, MAX_MCP_PREVIEW_TOTAL_CHARS - [...omittedSuffix].length - 1);
    return `${chars.slice(0, headLimit).join('')}\n${omittedSuffix}`;
  }
  return joined;
}

/**
 * 插件工具参数硬边界扫描上限：参数来自模型，必须假定其形状不可控。
 * 参数超出可审查范围时整次拒绝。
 */
const PLUGIN_ARG_SCAN_MAX_NODES = 512;
const PLUGIN_ARG_SCAN_MAX_DEPTH = 8;

/** 键名暗示该字段承载路径（与 `authorizeMcpCall` 的既有判据保持同一口径）。 */
const PLUGIN_PATH_KEY_HINT =
  /(?:path|directory|dir|cwd|filename|root|folder|files?|paths?|targets?|entries?)$/i;

/** `.git` 只按路径段命中：`foo/.git/config` 命中，`.gitignore` 不命中。 */
function hasGitPathSegment(value: string): boolean {
  return /(?:^|[\\/])\.git(?:[\\/]|$)/i.test(value);
}

function looksLikePluginPathValue(key: string, value: string): boolean {
  if (!value) return false;
  if (/^file:/i.test(value)) return true;
  // 非 file 的 URL 是网络地址，不是本地落点，不参与路径分层。
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return false;
  if (/^(?:[A-Za-z]:[\\/]|[\\/]{1,2}|\.{1,2}[\\/]|~[\\/])/.test(value)) return true;
  return PLUGIN_PATH_KEY_HINT.test(key) || value.includes('\\') || value.includes('/');
}

/**
 * 插件工具调用选项。
 *
 * `requireExplicitApproval` 是契约字段，其余为执行器传入的上下文补充（轮次/调用/取消信号）。
 * 不传 `turnId` 时回退到会话当前活跃轮次——真实工具调用发生在轮次内，必须有轮次才能落审批审计。
 */
export interface AuthorizePluginToolCallOptions {
  requireExplicitApproval?: boolean;
  pluginName?: string;
  summary?: string;
  /** 插件 ID（用于审批目标身份；缺省回退 `pluginName`）。 */
  pluginId?: string;
  /** 插件清单里声明的工具名（用于审批目标身份；缺省回退暴露名 `toolName`）。 */
  pluginToolName?: string;
  turnId?: string;
  callId?: string;
  signal?: AbortSignal;
}

export interface ExecutionGateServiceDeps {
  storage: Pick<StoragePort, 'getSession' | 'listFileChanges'> &
    Partial<Pick<StoragePort, 'getProject' | 'getAppState' | 'setAppState' | 'setPermissionMode'>>;
  requestAndAuditApproval: (input: RequestApprovalInput) => Promise<RequestApprovalOutcome>;
  /** 自动放行（smart 只读命令）也留审计；未提供时只放行不记——宿主应始终提供。 */
  recordAutoApprovalAudit?: (input: {
    sessionId: string;
    turnId: string;
    callId: string;
    toolName: string;
    actionType: 'exec';
    normalizedPath: string | null;
    summary: string;
    reason: string;
  }) => void;
}

/** 审批判官：把规则链无法定论的候选交给模型判定；返回 null 表示判官不可用。 */
export type ApprovalJudge = (input: {
  candidate: SmartWriteCandidate;
  ruleReason: string;
  signal?: AbortSignal;
}) => Promise<{ verdict: 'approve' | 'escalate'; reason: string } | null>;

export interface ExecutionGateOptions {
  service: ExecutionGateServiceDeps;
  policy?: PathPolicyConfig;
  maxAutoEditFileBytes?: number;
  maxAutoEditPerTurn?: number;
  allowAutoEdit?: boolean;
  clock?: ClockPort;
  /** 可选的模型判官；失败、超时或返回 null 时一律回退规则链结论。 */
  approvalJudge?: ApprovalJudge;
  /**
   * 团队只读第二道地板：防止只读成员绕过外层拦截执行写操作。
   *
   * 为什么在闸里再做一遍：executor 层已按 sessionId 拦过一次（那是第一道），
   * 但闸是**所有**写/删/命令的必经之路——把地板放这里，新加工具或绕过 executor 的
   * 调用路径都躲不开。返回拒绝理由即拒（null=放行）。
   *
   * 接线：宿主创建执行器时把 `TeamService.describeWriteDenial` 传进来
   * （切片 6 的 ipc-wiring 负责；executor.ts 属 tools-provider 写域，本切片只留能力缝）。
   */
  teamWriteGuard?: (sessionId: string) => string | null;
  /**
   * 队内互读豁免（裁决 A+C，#216）：目标路径是否属于「本队同域」。
   *
   * 语义（**按域不按角色**）：本队所有成员副本根 + 协调工作区根互相视为同域——
   * 队长/复核员读执行员的产物是协作的设计内动作，不该弹审批打断用户。
   *
   * 三条边界（每条都有用例钉）：
   * 1. **只管读**。写仍严格限各自根，本钩子不参与写/删/命令判定。
   * 2. **受保护优先级不变**：队内副本里的 vault / `.env` / 凭证照样先拦。
   * 3. **不按角色豁免**：执行员也要读队友产物，判据是「路径属于本队」而非「你是谁」。
   *
   * 为什么不在 path-guard 里做：那是「位置事实」层（`isCrossWorkspace` 只回答越界与否），
   * 队属关系是**运行期知识**，必须由宿主按 teamId 注入——476a769 的教训就是别把策略塞进事实层。
   */
  teamPeerRoots?: (sessionId: string) => readonly string[] | null;
  /**
   * 活跃队友工作区映射（[peer:<memberName>]/... 展示与回读解析的闸内补充源）。
   * 缺省时仅依赖 teamPeerRoots；提供时同时参与队内同域判定与 [peer:...] 输入解析。
   */
  teamPeerWorkspaces?: (sessionId: string) => readonly PeerWorkspaceEntry[] | null;
  /**
   * 父会话解析（权限体系 V2，动态继承用）。
   *
   * 子代理/团队成员的会话通过 `parentSessionId` 挂靠父会话。宿主注入
   * `storage.getSession(id)?.parentSessionId`，闸层据此让子会话**动态**继承父会话的
   * `L2` 会话授权——「动态」意味着读的是父会话当前的表，所以父撤销后子立失。
   *
   * **`L1` 单目标放行绝不向下继承**（不变量 4：L1 最高只允许本会话允许此目标）。
   * fail-closed：未注入 / 抛错 / 返回空一律视为「无父会话」。
   */
  resolveParentSessionId?: (sessionId: string) => string | null;
}

export interface GrantSessionPathInput {
  sessionId: string;
  /** 目标路径（宿主侧会重新分层与锚定，绝不信任调用方传来的根）。 */
  targetPath: string;
  access: GrantAccess;
  /** 仅已核对原审批的宿主可启用高敏单目标授权。 */
  allowSensitiveTarget?: boolean;
}

export interface GrantSessionPathResult {
  grant: SessionPathGrant | null;
  /** 明确拒绝原因（伪造 L0 / 盘符根 / 用户主目录根等）。 */
  rejected: string | null;
}

export interface AuthorizedReadContext {
  session: Session;
  evaluation: PathEvaluation;
  approvalOutcome: RequestApprovalOutcome | null;
  redactSensitiveOutput: boolean;
}

export interface AuthorizedWriteContext {
  session: Session;
  evaluation: PathEvaluation;
  approvalOutcome: RequestApprovalOutcome | null;
  autoApproved: boolean;
}

export interface AuthorizedSearchContext {
  session: Session;
  evaluation: PathEvaluation;
  approvalOutcome: RequestApprovalOutcome | null;
}

export interface AuthorizedWorkbenchContext {
  session: Session;
  evaluation: PathEvaluation;
}

function normalizeTurnCounterKey(sessionId: string, turnId: string): string {
  return `${sessionId}::${turnId}`;
}

/** 授权根比对的统一大小写口径（Windows 不区分大小写；POSIX 区分）。 */
function normalizeCompare(p: string): string {
  const normalized = path.normalize(p);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

type DirectoryPermission = Extract<PermissionGrantRequest, { access: string }>;

interface LocalPermission {
  grant: PermissionGrantRequest;
  turnId: string | null;
  workspace: string;
  previousMode: Session['permissionMode'];
  grantedAt: string;
}

type CommandPrefix = NonNullable<SessionPathGrant['commandPrefix']>;

function lowRiskCommandPrefix(command: string, workspace: string, policy?: PathPolicyConfig): CommandPrefix | null {
  const trimmed = command.trim();
  if (/^npm[ \t]+test$/.test(trimmed)) return 'npm test';
  if (/^git[ \t]+(?:--version|--help|status|log|diff|show|rev-parse|ls-files)(?:[ \t]+[A-Za-z0-9_./-]+)*$/.test(trimmed) &&
      isSmartReadonlyCommand(trimmed, { workspaceRoot: workspace, policy })) return 'git';
  return null;
}

function commandApprovalKey({ sessionId, turnId, callId }: Pick<ApprovalRequest, 'sessionId' | 'turnId' | 'callId'>): string {
  return JSON.stringify([sessionId, turnId, callId]);
}

/**
 * 计划模式的执行边界（强制，不靠提示词）。
 *
 * 为什么必须在闸上做：提示词只能「劝」模型不动手；一旦模型没守规矩，
 * 只有执行闸能真正拦住写盘、删除与命令。这里与 permissionMode 正交——
 * plan + full 也必须拦，用户要的是「先看方案」。
 *
 * exit_plan_mode 自身不走这个闸（它直接请求审批），所以退出路径不受影响。
 */
function assertNotPlanMode(session: Session, action: string): void {
  if (session.workMode === 'plan') {
    throw approvalDenied(
      `当前会话处于计划模式，禁止${action}。请先给出方案并调用 exit_plan_mode 经用户批准后再执行。`,
    );
  }
}

/** 可热更新的自动放行上限（与渲染层 clampSmartApprovalTuning 同源，批准尺度 1–64MiB / 1–200）。 */
const AUTO_EDIT_FILE_BYTES_MIN = 1;
const AUTO_EDIT_FILE_BYTES_MAX = 64 * 1024 * 1024;
const AUTO_EDIT_PER_TURN_MIN = 1;
const AUTO_EDIT_PER_TURN_MAX = 200;

/**
 * 执行闸：所有落盘 / 执行 / 删除 / 跨区访问的唯一必经路。
 *
 * **新增入口必查 protected 清单**（复核 P2-e，别踩这个坑）：
 * 任何新加的 `authorizeXxx` 方法，都必须按顺序问下面四件事，缺一条就是一个绕过口：
 * 1. `requireSession` —— 会话存在吗（不认识会话就没有策略可依）。
 * 2. `evaluatePath(...)` —— 路径安全吗（危险语法/链接/8.3 别名在 path-guard 里拒）。
 * 3. **受保护判定**：`evaluation.isVaultPath` / `isProtectedPath` —— vault、应用数据、凭证、
 *    `.env*`、`.git` 这些**永远先拒**。`extraRoots` 白名单不能解锁它们（用户放行一个目录
 *    不等于放行它里面的一切）。
 * 4. 策略档位（plan/readOnly/跨区/autoEdit/smart）—— 决定「问不问人」而不是「能不能」。
 *
 * 顺序错了会怎样：把档位判定放在受保护判定之前，`readOnly` 会话读 vault 就会走到
 * 「档位允许 + 没查 protected」的缝隙；把 extraRoots 放在受保护之前，白名单目录里嵌套的
 * vault 就会被当成普通文件。这两条都真发生过（我在 #127 就踩了后者）。
 */
export class ExecutionGate {
  private readonly service: ExecutionGateServiceDeps;
  private policy?: PathPolicyConfig;
  maxAutoEditFileBytes: number;
  maxAutoEditPerTurn: number;
  /**
   * 智能审批尺度热更新（M4 设置页「行为与工具」的 `smartApprovalTuning`，复核 #127 → #135）。
   *
   * 为什么是 setter 而不是让界面重建执行器：执行器在宿主启动时就注入 SessionService，
   * 重建会牵动在途轮次的工具引用（旧引用的 gate 仍是旧限额，反而更隐蔽）。
   * 这里只改两个**数值**，判定逻辑与构造期完全一致，风险面最小。
   *
   * 尺度口径（已批准）：**1–64MiB / 1–200**，与渲染层 `clampSmartApprovalTuning` 同源。
   * 我先前把上限写成构造期默认值（1MiB/20）是错的——那是「初始默认」，不是「可设上限」；
   * 设置页如果只能在 1/20 以内调，用户把「自动改文件」放宽的诉求就永远做不到。
   * 下限 1 仍然保留：0/负数会把自动放行彻底关死，那不是「调小」而是「关闸」。
   */
  setAutoEditLimits(input: {
    maxAutoEditFileBytes?: number;
    maxAutoEditPerTurn?: number;
  }): { maxAutoEditFileBytes: number; maxAutoEditPerTurn: number } {
    if (input.maxAutoEditFileBytes !== undefined) {
      this.maxAutoEditFileBytes = Math.min(
        AUTO_EDIT_FILE_BYTES_MAX,
        Math.max(AUTO_EDIT_FILE_BYTES_MIN, Math.trunc(input.maxAutoEditFileBytes)),
      );
    }
    if (input.maxAutoEditPerTurn !== undefined) {
      this.maxAutoEditPerTurn = Math.min(
        AUTO_EDIT_PER_TURN_MAX,
        Math.max(AUTO_EDIT_PER_TURN_MIN, Math.trunc(input.maxAutoEditPerTurn)),
      );
    }
    return {
      maxAutoEditFileBytes: this.maxAutoEditFileBytes,
      maxAutoEditPerTurn: this.maxAutoEditPerTurn,
    };
  }
  private readonly allowAutoEdit: boolean;
  private readonly clock: ClockPort;
  private readonly approvalJudge: ApprovalJudge | null;
  private readonly teamWriteGuard: ((sessionId: string) => string | null) | null;
  private readonly teamPeerRoots: ((sessionId: string) => readonly string[] | null) | null;
  private readonly teamPeerWorkspaces:
    | ((sessionId: string) => readonly PeerWorkspaceEntry[] | null)
    | null;
  private readonly resolveParentSessionId: ((sessionId: string) => string | null) | null;
  /**
   * 会话级临时授权（权限体系 V2）。
   *
   * **纯内存**：应用重启即清零，这是刻意的——临时放行不该活过进程。持久化会牵动
   * `sqlite-storage.ts`（本批 100% 冻结、SQLite v21 零改表），所以一律不落库。
   */
  private readonly sessionGrants = new Map<string, SessionPathGrant[]>();
  private readonly localPermissions = new Map<string, LocalPermission[]>();
  private readonly approvedCommandPrefixRequests = new Map<string, string>();
  private readonly turnEditCounts = new Map<string, number>();

  constructor(options: ExecutionGateOptions) {
    this.service = options.service;
    this.policy = options.policy;
    this.allowAutoEdit = options.allowAutoEdit ?? true;
    this.maxAutoEditFileBytes = Math.min(
      DEFAULT_MAX_AUTO_EDIT_FILE_BYTES,
      Math.max(1, options.maxAutoEditFileBytes ?? DEFAULT_MAX_AUTO_EDIT_FILE_BYTES),
    );
    this.maxAutoEditPerTurn = Math.min(
      DEFAULT_MAX_AUTO_EDIT_PER_TURN,
      Math.max(1, options.maxAutoEditPerTurn ?? DEFAULT_MAX_AUTO_EDIT_PER_TURN),
    );
    this.clock = options.clock ?? systemClock;
    this.approvalJudge = options.approvalJudge ?? null;
    this.teamWriteGuard = options.teamWriteGuard ?? null;
    this.teamPeerRoots = options.teamPeerRoots ?? null;
    this.teamPeerWorkspaces = options.teamPeerWorkspaces ?? null;
    this.resolveParentSessionId = options.resolveParentSessionId ?? null;
  }

  // ───────────── 会话级临时授权（sessionGrants） ─────────────

  private resolveParent(sessionId: string): string | null {
    if (!this.resolveParentSessionId) return null;
    try {
      const parent = this.resolveParentSessionId(sessionId);
      return typeof parent === 'string' && parent.trim() ? parent : null;
    } catch {
      return null;
    }
  }

  /**
   * 当前会话可见的临时授权：本会话自有 + 父会话动态继承的 **`L2`** 项。
   *
   * 「动态」是关键词：每次现读父会话的表，不缓存。父会话撤销后子会话下一次调用即刻失效，
   * 不需要任何同步推送——缓存会把这个失效延迟到重启。
   */
  listSessionGrants(sessionId: string): SessionPathGrant[] {
    const own = this.sessionGrants.get(sessionId) ?? [];
    const parentId = this.resolveParent(sessionId);
    const inherited = parentId
      ? (this.sessionGrants.get(parentId) ?? [])
          // 不变量 4：L1 单目标放行绝不向下继承。
          .filter((grant) => grant.tier === 'L2')
          .map((grant) => ({ ...grant, inheritedFrom: parentId }))
      : [];
    const workspace = this.service.storage.getSession(sessionId)?.workspaceRoot;
    const commands = (this.localPermissions.get(sessionId) ?? []).flatMap<SessionPathGrant>(({ grant, workspace: owner, grantedAt }) => {
      if (owner !== workspace || grant.scope !== 'command_prefix' || grant.duration !== 'session' ||
          (grant.prefix !== 'git' && grant.prefix !== 'npm test')) return [];
      return [{ root: grant.directory, access: 'exec', tier: 'L3', singleTarget: false,
        grantedAt, inheritedFrom: null, commandPrefix: grant.prefix }];
    });
    return [...inherited, ...own.map((grant) => ({ ...grant })), ...commands];
  }

  /**
   * 写入一条会话级临时授权。**宿主二次复验在此**（蓝图护栏 6）：
   * 重新跑 `classifyPathTier` + `isProhibitedGrantRoot`，绝不信任调用方传来的分层或根。
   */
  grantSessionPath(input: GrantSessionPathInput): GrantSessionPathResult {
    const session = this.requireSession(input.sessionId);
    const target = normalizeWindowsPosixDrivePath(input.targetPath);
    const evaluation = evaluatePath(target, session.workspaceRoot, this.policy);
    if (!path.isAbsolute(target) || !evaluation.ok || !evaluation.canonicalRealPath) {
      return { grant: null, rejected: '授权路径不安全或不是绝对路径' };
    }
    if (input.access === 'rw') this.assertWritable(session, '授权写入');
    const anchor = anchorGrantRoot(evaluation.canonicalRealPath, session.workspaceRoot, this.policy);
    const singleTarget = anchor.tier === 'L1';
    const targetRoot = isProhibitedGrantRoot(evaluation.canonicalRealPath, this.policy, singleTarget);
    const grantRoot = isProhibitedGrantRoot(anchor.root, this.policy, singleTarget);
    const rejected = targetRoot.reason ?? grantRoot.reason;
    if (rejected) return { grant: null, rejected };
    if (singleTarget && !input.allowSensitiveTarget) {
      return { grant: null, rejected: '高敏路径仅支持从原操作审批单目标放行' };
    }
    if (!singleTarget && (anchor.tier !== 'L2' || !anchor.allowPermanentGrant ||
      !fs.statSync(anchor.root, { throwIfNoEntry: false })?.isDirectory())) {
      return { grant: null, rejected: '只能授权工作区外的有效目录' };
    }
    const grant: SessionPathGrant = {
      root: anchor.root,
      access: input.access === 'rw' ? 'rw' : 'ro',
      tier: anchor.tier,
      singleTarget,
      grantedAt: this.clock.nowIso(),
      inheritedFrom: null,
    };
    const list = this.sessionGrants.get(input.sessionId) ?? [];
    const next = list.filter((item) => normalizeCompare(item.root) !== normalizeCompare(grant.root));
    next.push(grant);
    this.sessionGrants.set(input.sessionId, next);
    return { grant: { ...grant }, rejected: null };
  }

  /** 撤销单条（按根精确匹配；撤销父会话条目不会影响子会话自有项）。 */
  revokeSessionGrant(sessionId: string, root: string, commandPrefix?: CommandPrefix): boolean {
    if (commandPrefix) {
      const entries = this.localPermissions.get(sessionId) ?? [];
      const next = entries.filter(({ grant }) => !(grant.scope === 'command_prefix' && grant.duration === 'session' &&
        grant.prefix === commandPrefix && normalizeCompare(grant.directory) === normalizeCompare(root)));
      if (next.length === entries.length) return false;
      if (next.length > 0) this.localPermissions.set(sessionId, next);
      else this.localPermissions.delete(sessionId);
      return true;
    }
    const list = this.sessionGrants.get(sessionId);
    if (!list || list.length === 0) return false;
    const next = list.filter((item) => normalizeCompare(item.root) !== normalizeCompare(root));
    if (next.length === list.length) return false;
    if (next.length === 0) this.sessionGrants.delete(sessionId);
    else this.sessionGrants.set(sessionId, next);
    return true;
  }

  clearSessionGrants(sessionId: string): number {
    const count = this.sessionGrants.get(sessionId)?.length ?? 0;
    this.sessionGrants.delete(sessionId);
    this.localPermissions.delete(sessionId);
    return count;
  }

  hasPathGrant(sessionId: string, canonicalPath: string, tier: PathTier, access: GrantAccess, turnId?: string): boolean {
    if (tier !== 'L1' && tier !== 'L2') return false;
    const match = this.listSessionGrants(sessionId).some((grant) =>
      grant.tier === tier &&
      (access === 'ro' || grant.access === 'rw') &&
      (grant.singleTarget
        ? normalizeCompare(grant.root) === normalizeCompare(canonicalPath)
        : isSameOrSubPathCanonical(canonicalPath, grant.root)));
    if (match || tier === 'L1') return match;
    const session = this.service.storage.getSession(sessionId);
    if (session && this.hasDirectoryPermission(session, canonicalPath, access, turnId)) return true;
    const permanent = findPermanentExternalRoot(canonicalPath, this.policy);
    return !!permanent && (access === 'ro' || permanent.access === 'rw');
  }

  private localGrants(session: Session, turnId?: string): PermissionGrantRequest[] {
    return (this.localPermissions.get(session.id) ?? [])
      .filter((entry) => entry.workspace === session.workspaceRoot &&
        (entry.turnId === null || entry.turnId === turnId) &&
        (entry.grant.scope !== 'session_permission_mode' || entry.previousMode === session.permissionMode))
      .map((entry) => entry.grant);
  }

  private projectGrantKey(session: Session): string | null {
    const project = session.projectId ? this.service.storage.getProject?.(session.projectId) : null;
    return project ? `permission_grants_v1:${project.id}` : null;
  }

  private projectGrants(key: string): DirectoryPermission[] {
    const stored = this.service.storage.getAppState?.(key);
    return Array.isArray(stored) ? stored.filter((item): item is DirectoryPermission =>
      item?.scope === 'project_grant' && item.duration === 'project' && typeof item.directory === 'string' &&
      (item.access === 'ro' || item.access === 'rw' || item.access === 'exec')) : [];
  }

  private hasDirectoryPermission(session: Session, canonicalPath: string, access: GrantAccess | 'exec', turnId?: string): boolean {
    const projectKey = this.projectGrantKey(session);
    const grants = [...this.localGrants(session, turnId), ...(projectKey ? this.projectGrants(projectKey) : [])];
    return grants.some((grant) => 'access' in grant &&
      (grant.access === access || (access === 'ro' && grant.access === 'rw')) &&
      isSameOrSubPathCanonical(canonicalPath, grant.directory));
  }

  private rememberLocalPermission(session: Session, turnId: string, grant: PermissionGrantRequest): void {
    const boundTurn = grant.duration === 'turn' ? turnId : null;
    const entries = (this.localPermissions.get(session.id) ?? []).filter((entry) =>
      entry.workspace === session.workspaceRoot && (entry.turnId === null || entry.turnId === turnId) &&
      !(entry.turnId === boundTurn && (JSON.stringify(entry.grant) === JSON.stringify(grant) ||
        (entry.grant.scope === 'session_permission_mode' && grant.scope === 'session_permission_mode'))));
    entries.push({ grant, turnId: boundTurn, workspace: session.workspaceRoot,
      previousMode: session.permissionMode, grantedAt: this.clock.nowIso() });
    this.localPermissions.set(session.id, entries);
  }

  private resolvePermissionRequest(session: Session, grant: PermissionGrantRequest): PermissionGrantRequest {
    if (grant.scope === 'session_permission_mode') return grant;
    const target = evaluatePath(grant.directory, session.workspaceRoot, this.policy);
    const directory = target.canonicalRealPath;
    if (!target.ok || !directory || !target.targetStat?.isDirectory) {
      throw validationError('授权目标必须是现有目录');
    }
    this.assertNotDeadZone(target);
    if (target.isProtectedPath || target.isVaultPath || isProhibitedGrantRoot(directory, this.policy).prohibited) {
      throw approvalDenied('受保护目录仅能通过具体操作单次审批');
    }
    if (grant.scope === 'command_prefix' && target.pathTier !== 'L3') {
      throw approvalDenied('命令前缀授权仅适用于当前工作区');
    }
    return { ...grant, directory };
  }

  /** 只接收宿主查到的待审批卡。实际登记留给命令闸在校验审批回执后完成。 */
  approveSessionCommandPrefix(request: ApprovalRequest, submit: () => void): void {
    const { action, commandGrant } = request;
    const directory = action.cwd;
    const session = this.sessionForTurn(request.sessionId, request.turnId);
    this.assertWritable(session, '授权命令前缀');
    const prefix = directory && action.command ? lowRiskCommandPrefix(action.command, directory, this.policy) : null;
    if (action.toolName !== 'run_command' || action.actionType !== 'exec' || !directory ||
        !action.normalizedPath || normalizeCompare(action.normalizedPath) !== normalizeCompare(directory) ||
        request.pathTier !== 'L3' || request.isProtectedPath || !prefix || prefix !== commandGrant?.prefix) {
      throw validationError(t('errors.runtime.approvalScopeUnsupported'));
    }
    const resolved = this.resolvePermissionRequest(session, { scope: 'command_prefix', prefix, directory, duration: 'session' });
    if (resolved.scope !== 'command_prefix' || normalizeCompare(resolved.directory) !== normalizeCompare(directory)) {
      throw approvalMismatch('审批后命令工作目录发生变化');
    }
    submit();
    this.approvedCommandPrefixRequests.set(commandApprovalKey(request), request.id);
  }

  async requestPermissionGrant(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    grant: PermissionGrantRequest;
    reason: string;
    signal?: AbortSignal;
  }): Promise<PermissionGrantRequest> {
    const session = this.requireSession(input.sessionId);
    this.assertWritable(session, '申请权限授权');
    const grant = this.resolvePermissionRequest(session, input.grant);
    const projectKey = grant.scope === 'project_grant' ? this.projectGrantKey(session) : null;
    if (grant.scope === 'project_grant' && (!projectKey || !this.service.storage.setAppState)) {
      throw validationError('项目授权需要已关联的项目');
    }
    if (grant.scope === 'session_permission_mode' && grant.duration === 'session' && !this.service.storage.setPermissionMode) {
      throw validationError('当前桌面应用无法更新会话权限模式');
    }
    const pathTarget = 'directory' in grant ? grant.directory : null;
    const labels = { ro: '读取', rw: '读取和写入', exec: '执行命令', turn: '本轮', session: '本会话', project: '当前项目' };
    const targetLabel = grant.scope === 'session_permission_mode' ? `权限模式 ${grant.mode}`
      : grant.scope === 'command_prefix' ? `在 ${grant.directory} 运行 ${grant.prefix === 'git' ? '只读 Git 子命令' : grant.prefix}`
        : `${labels[grant.access]} ${grant.directory}`;
    const scopeNote = grant.scope === 'command_prefix' && grant.prefix === 'npm test'
      ? 'npm test 会执行该项目配置的测试脚本，实际文件和网络访问取决于命令的沙箱状态。'
      : 'access' in grant && grant.access === 'rw' ? '大幅缩减文件内容等高风险改动仍按当前模式确认。' : '';
    const action = {
      toolName: 'request_permission_grant', actionType: 'exec' as const,
      normalizedPath: pathTarget, cwd: session.workspaceRoot, args: [JSON.stringify(grant)],
    };
    const outcome = await this.service.requestAndAuditApproval({
      sessionId: session.id, turnId: input.turnId, callId: input.callId, action,
      summary: `授权${targetLabel}（${labels[grant.duration]}）`,
      consequence: `批准后，授权在${labels[grant.duration]}内生效。敏感路径与 Vault 仍受现有边界约束。${scopeNote}\n申请原因：${input.reason}`,
      requireUserApproval: true, permissionGrant: grant, signal: input.signal,
      isCrossWorkspace: pathTarget ? this.classifyTarget(session, pathTarget).tier === 'L2' : false,
    });
    input.signal?.throwIfAborted();
    const binding = verifyApprovalBinding(outcome.request, outcome.decision, createApprovalActionIdentity({
      ...action, sessionId: session.id, turnId: input.turnId, callId: input.callId,
    }), this.clock.nowIso());
    if (!binding.valid) throw approvalMismatch(binding.reason);
    const current = this.requireSession(session.id);
    this.assertWritable(current, '应用权限授权');
    if (session.workspaceRoot !== current.workspaceRoot || session.projectId !== current.projectId ||
        session.permissionMode !== current.permissionMode || current.deletedAt ||
        (current.activeTurnId !== null && current.activeTurnId !== input.turnId) ||
        JSON.stringify(this.resolvePermissionRequest(current, grant)) !== JSON.stringify(grant) ||
        (projectKey && this.projectGrantKey(current) !== projectKey)) {
      throw approvalMismatch('审批后授权目标或会话状态发生变化');
    }
    if (projectKey && grant.scope === 'project_grant') {
      const grants = this.projectGrants(projectKey).filter((item) =>
        normalizeCompare(item.directory) !== normalizeCompare(grant.directory) || item.access !== grant.access);
      this.service.storage.setAppState!(projectKey, [...grants, grant]);
    } else if (grant.scope === 'session_permission_mode' && grant.duration === 'session') {
      this.service.storage.setPermissionMode!(session.id, grant.mode);
      this.localPermissions.set(session.id, (this.localPermissions.get(session.id) ?? [])
        .filter((entry) => entry.grant.scope !== 'session_permission_mode'));
    } else {
      this.rememberLocalPermission(session, input.turnId, grant);
    }
    return grant;
  }

  private requestPathApproval(session: Session, input: RequestApprovalInput): Promise<RequestApprovalOutcome> {
    if (session.permissionMode !== 'full' || (!input.isProtectedPath && !input.isCrossWorkspace)) {
      return this.service.requestAndAuditApproval(input);
    }
    return this.service.requestAndAuditApproval({
      ...input,
      consequence: `${input.consequence}\n${t(input.isProtectedPath ? 'chat.approvalFullProtected' : 'chat.approvalFullCrossWorkspace')}`,
      fullModeBoundary: input.isProtectedPath ? 'protected_path' : 'cross_workspace',
      requireUserApproval: true,
    });
  }

  /** 目标分层（供审批卡决定四钮 vs 三钮，以及宿主二次复验）。 */
  classifyTarget(session: Session, canonicalPath: string): ReturnType<typeof classifyPathTier> {
    return classifyPathTier(canonicalPath, session.workspaceRoot, this.policy);
  }

  /** 目标授权根锚定（供审批卡展示「本会话允许 <目录名>」与宿主复验）。 */
  anchorTarget(session: Session, canonicalPath: string): ReturnType<typeof anchorGrantRoot> {
    return anchorGrantRoot(canonicalPath, session.workspaceRoot, this.policy);
  }

  assertNotDeadZone(evaluation: PathEvaluation): void {
    if (evaluation.pathTier === 'L0') {
      throw approvalDenied(`命中物理死区（L0）：${evaluation.protectedReason ?? '禁止访问'}`);
    }
  }

  private autoReadReason(session: Session, evaluation: PathEvaluation, canonical: string, turnId?: string): string | null {
    if (evaluation.pathTier === 'L1') {
      return this.hasPathGrant(session.id, canonical, 'L1', 'ro') ? '本会话高敏单目标授权' : null;
    }
    if (evaluation.pathTier === 'L3') {
      if (!evaluation.isProtectedPath) return '';
      return this.allowAutoEdit && session.permissionMode === 'full' && !evaluation.isHardHostBoundary
        ? '极速模式自动放行工作区开发文件读取' : null;
    }
    if (evaluation.isProtectedPath) return null;
    if (this.hasPathGrant(session.id, canonical, 'L2', 'ro', turnId)) return '外部目录已有授权';
    if (this.isInsideTeamPeerRoots(session.id, canonical)) return '本队工作区互读';
    if (this.allowAutoEdit && !this.policy?.strictExternalReadApproval &&
      (session.permissionMode === 'full' || session.permissionMode === 'autoEdit' || session.permissionMode === 'smart')) {
      return '工作区外普通目录读取直通';
    }
    return null;
  }

  /** 审批卡附加元数据：分层、授权根、读写档与是否允许永久。 */
  private buildGrantMeta(
    session: Session,
    canonicalPath: string,
    access: GrantAccess,
  ): {
    pathTier: PathTier;
    grantScopeRoot: string | null;
    grantAccess: GrantAccess;
    allowPermanentGrant: boolean;
  } {
    const anchor = this.anchorTarget(session, canonicalPath);
    return {
      pathTier: anchor.tier,
      grantScopeRoot: anchor.tier === 'L3' || isProhibitedGrantRoot(anchor.root, this.policy, true).prohibited ? null : anchor.root,
      grantAccess: access,
      allowPermanentGrant: anchor.allowPermanentGrant,
    };
  }

  /**
   * 团队只读地板（第二道）：任何写/删/命令都要先过它。
   *
   * 错误码取 APPROVAL_DENIED——这是「权限不够」，与 session 级 readOnly 同一语义
   * （模型据此改口去留言请协调员开门，而不是换个工具硬试）。但它同时是 provider 的
   * **致命码**（`isFatalToolErrorCode`）：全队只读是用户显式开的闸，整轮停下是对的——
   * 继续让模型在只读团队里反复试写，只会烧额度。
   */
  private assertTeamWritable(sessionId: string, action: string): void {
    if (!this.teamWriteGuard) return;
    const denial = this.teamWriteGuard(sessionId);
    if (denial) {
      throw approvalDenied(`团队只读已开启，禁止${action}：${denial}`);
    }
  }

  private assertWritable(session: Session, action: string): void {
    assertNotPlanMode(session, action);
    this.assertTeamWritable(session.id, action);
    if (session.permissionMode === 'readOnly') throw approvalDenied(`当前会话处于只读模式，禁止${action}`);
  }

  getPathPolicy(): PathPolicyConfig | undefined {
    return this.policy;
  }

  /**
   * 路径策略热更新（M4 设置页「可访问目录范围」，复核 #146）。
   *
   * 为什么必须有：`this.policy` 原本是构造期快照，而 `extraRoots` 是**用户后来在设置里加的**。
   * 不同步更新的后果不是报错，而是**自相矛盾**——同一个白名单目录，预览能读（走宿主自己拼的 policy），
   * 工作台写入却被拒（走这个旧快照），用户会以为「设置没生效」。
   *
   * 语义：整体替换而不是合并。策略是一份完整配置（vault/storageDir/extraRoots 互相有优先级关系），
   * 片段合并会让旧值残留成「上一版策略 + 这一版白名单」的杂交体，比不更新更难查。
   * 传 `undefined` 表示回到「无额外策略」。
   */
  setPathPolicy(policy: PathPolicyConfig | undefined): PathPolicyConfig | undefined {
    this.policy = policy;
    return this.policy;
  }

  /**
   * 目标是否落在「本队同域」内（裁决 A+C，#216；P1-a 检索族/workbench 同用，#263）。
   *
   * 边界与容错：
   * - 宿主没注入钩子 / 钩子抛错 / 返回空 → **一律 false**（fail-closed，回到既有审批行为）。
   *   一次查询失败绝不能变成「全队任意路径免审批」。
   * - 路径比对用 `isSameOrSubPathCanonical`（同一规范化口径，Windows 大小写/分隔符一致）。
   * - **入参必须是 canonicalRealPath**（调用方全部传 `evaluation.canonicalRealPath`）：
   *   这里纯词法比对、不重新求真实路径，若有人把 rawPath 传进来，`..`/符号链接可绕过。
   *   当前无缓存：每次调用都跑钩子（≤12 成员规模可接受；安全侧宁可慢——缓存会让
   *   「killed 退出同域」延迟生效，复核 P2-a 登记）。
   */
  /** 只读获取当前会话可见的活跃队友工作区列表（fail-closed：无钩子或抛错一律 null）。 */
  getTeamPeerWorkspaces(sessionId: string): readonly PeerWorkspaceEntry[] | null {
    if (!this.teamPeerWorkspaces) return null;
    try {
      const entries = this.teamPeerWorkspaces(sessionId);
      return entries && entries.length > 0 ? entries : null;
    } catch {
      return null;
    }
  }

  private isInsideTeamPeerRoots(sessionId: string, canonicalPath: string): boolean {
    if (this.teamPeerRoots) {
      let roots: readonly string[] | null;
      try {
        roots = this.teamPeerRoots(sessionId);
      } catch {
        roots = null;
      }
      if (
        roots &&
        roots.length > 0 &&
        roots.some((root) => {
          if (typeof root !== 'string' || root.trim().length === 0) return false;
          return isSameOrSubPathCanonical(canonicalPath, root);
        })
      ) {
        return true;
      }
    }
    const peerWorkspaces = this.getTeamPeerWorkspaces(sessionId);
    if (peerWorkspaces && peerWorkspaces.length > 0) {
      return peerWorkspaces.some((entry) => {
        if (typeof entry.workspacePath !== 'string' || entry.workspacePath.trim().length === 0) {
          return false;
        }
        return isSameOrSubPathCanonical(canonicalPath, entry.workspacePath);
      });
    }
    return false;
  }

  /**
   * 只读查询：该路径是否落在本会话所属团队的任一根内（协调工作区 + 成员副本）。
   *
   * 供工具层第二道地板复用同一判据（P1-a / #267：find_files 逐条复核不得把
   * gate 已豁免的队内命中过滤成空）。**一个事实一个真源**：工具层不另查队属，
   * 否则两套判据必然漂移（本轮 P0 的成因就是 isCrossWorkspace 被当两个信号用）。
   *
   * ⚠️ 入参必须是 `canonicalRealPath`（evaluatePath 的产物）：内部纯词法比对，
   * 传 rawPath 会被 `..`/符号链接绕过。fail-closed：无钩子/异常/空列表一律 false。
   * 只表达「队属」，不表达「受保护与否」——调用方须自行先拒受保护路径。
   */
  isTeamPeerPath(sessionId: string, canonicalPath: string): boolean {
    return this.isInsideTeamPeerRoots(sessionId, canonicalPath);
  }

  private requireSession(sessionId: string): Session {
    const session = this.service.storage.getSession(sessionId);
    if (!session) {
      throw new CoreError('NOT_FOUND', `未找到 Session：${sessionId}`, {
        displayMessage: () => t('errors.coreTools.workbenchSessionMissing', { id: sessionId }),
      });
    }
    return isTurnPlanning(this.service.storage, session.id, session.activeTurnId)
      ? { ...session, workMode: 'plan' }
      : session;
  }

  private sessionForTurn(sessionId: string, turnId: string): Session {
    const session = this.requireSession(sessionId);
    if (session.permissionMode === 'readOnly') return session;
    const mode = this.localGrants(session, turnId).reverse().find((grant) => grant.scope === 'session_permission_mode');
    return mode?.scope === 'session_permission_mode' ? { ...session, permissionMode: mode.mode } : session;
  }

  private getEffectiveTurnEditCount(sessionId: string, turnId: string): number {
    const key = normalizeTurnCounterKey(sessionId, turnId);
    const inMemory = this.turnEditCounts.get(key) ?? 0;
    const persisted = this.service.storage.listFileChanges(sessionId, turnId).length;
    return Math.max(inMemory, persisted);
  }

  recordAutoEditUsed(sessionId: string, turnId: string): void {
    const key = normalizeTurnCounterKey(sessionId, turnId);
    const next = this.getEffectiveTurnEditCount(sessionId, turnId) + 1;
    this.turnEditCounts.set(key, next);
  }

  /**
   * 自动放行审计留痕：
   * - `exec` 复用注入的 `recordAutoApprovalAudit`（走 SessionService 的 fenced 写入）；
   * - 其余 actionType（或未注入回调时）在存储支持 `recordApprovalAudit` 时直接写 `auditOnly: true` 记录，
   *   确保 `full` 模式下的每次自动放行均有据可查且不破坏既有服务签名。
   */
  private recordAutoAudit(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    toolName: string;
    actionType: ApprovalActionType;
    normalizedPath: string | null;
    cwd?: string | null;
    command?: string | null;
    summary: string;
    reason: string;
    userConfirmed?: boolean;
  }): void {
    if (!input.userConfirmed && input.actionType === 'exec' && this.service.recordAutoApprovalAudit) {
      this.service.recordAutoApprovalAudit({
        sessionId: input.sessionId,
        turnId: input.turnId,
        callId: input.callId,
        toolName: input.toolName,
        actionType: 'exec',
        normalizedPath: input.normalizedPath,
        summary: input.summary,
        reason: input.reason,
      });
      return;
    }

    const storage = this.service.storage as Partial<Pick<StoragePort, 'recordApprovalAudit'>>;
    if (typeof storage.recordApprovalAudit !== 'function') {
      return;
    }

    const action = createApprovalActionIdentity({
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      toolName: input.toolName,
      actionType: input.actionType,
      normalizedPath: input.normalizedPath,
      cwd: input.cwd ?? input.normalizedPath,
      command: input.command ?? null,
    });
    const now = this.clock.nowIso();
    storage.recordApprovalAudit({
      id: `audit_${crypto.randomUUID().replace(/-/g, '')}`,
      approvalId: `${input.userConfirmed ? 'appr' : 'auto'}_${crypto.randomUUID().replace(/-/g, '')}`,
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      actionDigest: action.actionDigest,
      toolName: input.toolName,
      actionType: input.actionType,
      normalizedPath: input.normalizedPath,
      summary: input.summary,
      decision: 'approved',
      decidedByProcessId: input.userConfirmed ? 'desktop-user' : 'execution-gate',
      reason: input.reason,
      auditOnly: true,
      requestedAt: now,
      decidedAt: now,
    });
  }

  async authorizeRead(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    rawPath: string;
    toolName?: string;
    maxBytesToSend?: number;
    signal?: AbortSignal;
  }): Promise<AuthorizedReadContext> {
    const session = this.sessionForTurn(input.sessionId, input.turnId);
    const resolvedRawPath = resolvePeerInputPath(
      input.rawPath,
      this.getTeamPeerWorkspaces(session.id),
    );
    const eval1 = evaluatePath(resolvedRawPath, session.workspaceRoot, this.policy);
    if (!eval1.ok || !eval1.canonicalRealPath) {
      throw validationError(`拒绝不安全路径（${eval1.reason ?? 'invalid_path'}）：${input.rawPath}`);
    }

    this.assertNotDeadZone(eval1);
    const automatic = this.autoReadReason(session, eval1, eval1.canonicalRealPath, input.turnId);
    if (automatic !== null) {
      if (automatic) this.recordAutoAudit({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: input.toolName ?? 'read_file',
        actionType: eval1.isProtectedPath ? 'sensitiveRead' : 'read',
        normalizedPath: eval1.canonicalRealPath,
        cwd: session.workspaceRoot,
        summary: `读取：${path.basename(eval1.canonicalRealPath)}`,
        reason: automatic,
      });
      return {
        session,
        evaluation: eval1,
        approvalOutcome: null,
        redactSensitiveOutput: eval1.isProtectedPath || eval1.isCrossWorkspace,
      };
    }

    const actionType = eval1.isProtectedPath ? 'sensitiveRead' : 'crossWorkspace';
    const toolName = input.toolName ?? 'read_file';
    const maxPreview = input.maxBytesToSend ?? 64 * 1024;
    const outcome = await this.requestPathApproval(session, {
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      action: {
        toolName,
        actionType,
        normalizedPath: eval1.canonicalRealPath,
        cwd: session.workspaceRoot,
      },
      summary: `读取${eval1.isProtectedPath ? '受保护' : '跨工作区'}文件：${path.basename(eval1.canonicalRealPath)}`,
      consequence: `将读取 ${eval1.canonicalRealPath}（最多 ${maxPreview} 字节，经已知密钥模式脱敏后）并发送给模型；风险原因：${eval1.protectedReason ?? '跨出当前会话工作区'}`,
      isProtectedPath: eval1.isProtectedPath,
      isCrossWorkspace: eval1.isCrossWorkspace,
      sendsToModel: true,
      signal: input.signal,
      requireUserApproval: eval1.pathTier === 'L1',
      ...this.buildGrantMeta(session, eval1.canonicalRealPath, 'ro'),
    });

    const eval2 = evaluatePath(resolvedRawPath, session.workspaceRoot, this.policy);
    if (!eval2.ok || !eval2.canonicalRealPath) {
      throw approvalMismatch(`审批后路径状态不再安全（${eval2.reason ?? 'invalid'}）：${input.rawPath}`);
    }
    if (normalizeCompare(eval2.canonicalRealPath) !== normalizeCompare(eval1.canonicalRealPath) ||
      eval2.pathTier !== eval1.pathTier) {
      throw approvalMismatch('审批后目标真实路径发生漂移，审批作废');
    }

    const currentIdentity = createApprovalActionIdentity({
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      toolName,
      actionType,
      normalizedPath: eval2.canonicalRealPath,
      cwd: session.workspaceRoot,
    });
    const binding = verifyApprovalBinding(
      outcome.request,
      outcome.decision,
      currentIdentity,
      this.clock.nowIso(),
    );
    if (!binding.valid) {
      throw approvalMismatch(binding.reason);
    }

    return {
      session,
      evaluation: eval2,
      approvalOutcome: outcome,
      redactSensitiveOutput: eval2.isProtectedPath || eval2.isCrossWorkspace,
    };
  }

  async authorizeWrite(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    toolName: 'write_file' | 'edit_file';
    rawPath: string;
    beforeContentHash: string | null;
    afterContentHash: string | null;
    newSizeBytes: number;
    /** 写入前的文件大小；新建文件传 null。 */
    currentSizeBytes?: number | null;
    summary: string;
    consequence: string;
    sendsToModel?: boolean;
    signal?: AbortSignal;
  }): Promise<AuthorizedWriteContext> {
    const session = this.sessionForTurn(input.sessionId, input.turnId);
    this.assertWritable(session, '写入或修改文件');
    const eval1 = evaluatePath(input.rawPath, session.workspaceRoot, this.policy);
    if (!eval1.ok || !eval1.canonicalRealPath) {
      throw validationError(`拒绝不安全写入路径（${eval1.reason ?? 'invalid_path'}）：${input.rawPath}`);
    }
    this.assertNotDeadZone(eval1);
    const tier = eval1.pathTier!;
    const sensitiveGranted = tier === 'L1' && this.hasPathGrant(session.id, eval1.canonicalRealPath, tier, 'rw');
    const writeGranted = tier === 'L2' && !eval1.isProtectedPath &&
      this.hasPathGrant(session.id, eval1.canonicalRealPath, tier, 'rw', input.turnId);
    const needsCrossWorkspaceApproval = eval1.isCrossWorkspace && !writeGranted;

    const turnEditCount = this.getEffectiveTurnEditCount(session.id, input.turnId);
    const destructiveShrink = isDestructiveShrink(
      input.currentSizeBytes ?? null,
      input.newSizeBytes,
    );
    if (!eval1.isProtectedPath && !destructiveShrink &&
        this.hasDirectoryPermission(this.requireSession(input.sessionId), eval1.canonicalRealPath, 'rw', input.turnId)) {
      this.recordAutoAudit({
        sessionId: session.id, turnId: input.turnId, callId: input.callId, toolName: input.toolName,
        actionType: eval1.exists ? 'edit' : 'write', normalizedPath: eval1.canonicalRealPath,
        cwd: session.workspaceRoot, summary: input.summary, reason: '已授权读取和写入此目录',
      });
      return { session, evaluation: eval1, approvalOutcome: null, autoApproved: true };
    }
    const autoEditAllowed =
      this.allowAutoEdit &&
      session.permissionMode === 'autoEdit' &&
      !needsCrossWorkspaceApproval &&
      !eval1.isProtectedPath &&
      tier !== 'L1' &&
      // 自主模式也不能静默清空或砍掉大半文件：这类写入一律回到人工确认。
      !destructiveShrink &&
      input.newSizeBytes <= this.maxAutoEditFileBytes &&
      turnEditCount < this.maxAutoEditPerTurn;

    if (autoEditAllowed) {
      return {
        session,
        evaluation: eval1,
        approvalOutcome: null,
        autoApproved: true,
      };
    }

    // 智能审批：规则链先判；规则链无法定论（escalate）时再问模型判官。
    // 判官失败、超时、空结果一律回退规则链结论（fail-closed），绝不因故障放行。
    let smartVerdict: SmartVerdictResult | null = null;
    if (
      this.allowAutoEdit &&
      session.permissionMode === 'smart' &&
      !needsCrossWorkspaceApproval &&
      tier !== 'L1'
    ) {
      const candidate: SmartWriteCandidate = {
        canonicalRealPath: eval1.canonicalRealPath,
        isProtectedPath: eval1.isProtectedPath,
        isCrossWorkspace: needsCrossWorkspaceApproval,
        newSizeBytes: input.newSizeBytes,
        currentSizeBytes: input.currentSizeBytes ?? null,
        turnEditCount,
      };
      const policyForJudge = {
        maxFileBytes: this.maxAutoEditFileBytes,
        maxEditsPerTurn: this.maxAutoEditPerTurn,
      };
      smartVerdict = judgeSmartWrite(candidate, policyForJudge);
      if (smartVerdict.verdict === 'escalate' && this.approvalJudge) {
        const judged = await this.runApprovalJudge(candidate, smartVerdict.reason, input.signal);
        if (judged) {
          smartVerdict = judged;
        }
      }
    }

    if (smartVerdict?.verdict === 'approve') {
      return {
        session,
        evaluation: eval1,
        approvalOutcome: null,
        autoApproved: true,
      };
    }

    if (sensitiveGranted || (this.allowAutoEdit && session.permissionMode === 'full' &&
      !eval1.isProtectedPath && !needsCrossWorkspaceApproval)) {
      this.recordAutoAudit({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: input.toolName,
        actionType: eval1.exists ? 'edit' : 'write',
        normalizedPath: eval1.canonicalRealPath,
        cwd: session.workspaceRoot,
        summary: input.summary,
        reason: sensitiveGranted ? '本会话高敏单目标授权' : '极速模式自动放行写入',
      });
      return {
        session,
        evaluation: eval1,
        approvalOutcome: null,
        autoApproved: true,
      };
    }

    const actionType = eval1.isCrossWorkspace
      ? 'crossWorkspace'
      : eval1.exists
        ? 'edit'
        : 'write';

    const outcome = await this.requestPathApproval(session, {
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      action: {
        toolName: input.toolName,
        actionType,
        normalizedPath: eval1.canonicalRealPath,
        cwd: session.workspaceRoot,
        beforeContentHash: input.beforeContentHash,
        afterContentHash: input.afterContentHash,
      },
      summary:
        smartVerdict?.verdict === 'escalate'
          ? `${input.summary}（智能审批升级：${smartVerdict.reason}）`
          : input.summary,
      consequence:
        smartVerdict?.verdict === 'escalate'
          ? `${input.consequence}（智能审批升级：${smartVerdict.reason}）`
          : input.consequence,
      isProtectedPath: eval1.isProtectedPath,
      isCrossWorkspace: eval1.isCrossWorkspace,
      sendsToModel: input.sendsToModel ?? false,
      signal: input.signal,
      requireUserApproval: eval1.pathTier === 'L1',
      ...this.buildGrantMeta(session, eval1.canonicalRealPath, 'rw'),
    });

    const eval2 = evaluatePath(input.rawPath, session.workspaceRoot, this.policy);
    if (!eval2.ok || !eval2.canonicalRealPath) {
      throw approvalMismatch(`审批后写入路径不再安全（${eval2.reason ?? 'invalid'}）：${input.rawPath}`);
    }
    if (normalizeCompare(eval2.canonicalRealPath) !== normalizeCompare(eval1.canonicalRealPath) ||
      eval2.pathTier !== eval1.pathTier) {
      throw approvalMismatch('审批后写入真实路径发生漂移，审批作废');
    }

    const currentIdentity = createApprovalActionIdentity({
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      toolName: input.toolName,
      actionType,
      normalizedPath: eval2.canonicalRealPath,
      cwd: session.workspaceRoot,
      beforeContentHash: input.beforeContentHash,
      afterContentHash: input.afterContentHash,
    });
    const binding = verifyApprovalBinding(
      outcome.request,
      outcome.decision,
      currentIdentity,
      this.clock.nowIso(),
    );
    if (!binding.valid) {
      throw approvalMismatch(binding.reason);
    }

    return {
      session,
      evaluation: eval2,
      approvalOutcome: outcome,
      autoApproved: false,
    };
  }

  /**
   * 删除授权：ask/smart/autoEdit 下删除一律走人工确认；
   * full 模式下工作区内非硬边界文件（含默认回收站与 permanent=true）自动放行并记审计；
   * 受保护硬边界、越界路径、plan、readOnly 与 teamReadonly 仍严格拦截/确认。
   */
  async authorizeDelete(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    rawPath: string;
    beforeContentHash: string | null;
    permanent: boolean;
    summary: string;
    consequence: string;
    signal?: AbortSignal;
  }): Promise<{ session: Session; evaluation: ReturnType<typeof evaluatePath>; autoApproved?: boolean }> {
    const session = this.sessionForTurn(input.sessionId, input.turnId);
    this.assertWritable(session, '删除文件');
    const eval1 = evaluatePath(input.rawPath, session.workspaceRoot, this.policy);
    if (!eval1.ok || !eval1.canonicalRealPath) {
      throw validationError(
        `拒绝不安全删除路径（${eval1.reason ?? 'invalid_path'}）：${input.rawPath}`,
      );
    }
    this.assertNotDeadZone(eval1);
    const tier = eval1.pathTier!;
    const sensitiveGranted = tier === 'L1' && this.hasPathGrant(session.id, eval1.canonicalRealPath, tier, 'rw');
    const deleteGranted = tier === 'L2' && !eval1.isProtectedPath &&
      this.hasPathGrant(session.id, eval1.canonicalRealPath, tier, 'rw', input.turnId);
    const needsCrossWorkspaceApproval = eval1.isCrossWorkspace && !deleteGranted;

    if (sensitiveGranted || (this.allowAutoEdit && session.permissionMode === 'full' &&
      !eval1.isProtectedPath && !needsCrossWorkspaceApproval)) {
      this.recordAutoAudit({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: 'delete_file',
        actionType: 'delete',
        normalizedPath: eval1.canonicalRealPath,
        cwd: session.workspaceRoot,
        summary: input.summary,
        reason: sensitiveGranted ? '本会话高敏单目标授权' : '极速模式自动放行删除',
      });
      return { session, evaluation: eval1, autoApproved: true };
    }

    const outcome = await this.requestPathApproval(session, {
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      action: {
        toolName: 'delete_file',
        actionType: 'delete',
        normalizedPath: eval1.canonicalRealPath,
        cwd: session.workspaceRoot,
        beforeContentHash: input.beforeContentHash,
        afterContentHash: null,
      },
      summary: input.summary,
      consequence: input.consequence,
      isProtectedPath: eval1.isProtectedPath,
      isCrossWorkspace: eval1.isCrossWorkspace,
      sendsToModel: false,
      signal: input.signal,
      requireUserApproval: eval1.pathTier === 'L1',
      ...this.buildGrantMeta(session, eval1.canonicalRealPath, 'rw'),
    });

    const eval2 = evaluatePath(input.rawPath, session.workspaceRoot, this.policy);
    if (!eval2.ok || !eval2.canonicalRealPath) {
      throw approvalMismatch(
        `审批后删除路径不再安全（${eval2.reason ?? 'invalid'}）：${input.rawPath}`,
      );
    }
    if (normalizeCompare(eval2.canonicalRealPath) !== normalizeCompare(eval1.canonicalRealPath) ||
      eval2.pathTier !== eval1.pathTier) {
      throw approvalMismatch('审批后删除真实路径发生漂移，审批作废');
    }
    const currentIdentity = createApprovalActionIdentity({
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      toolName: 'delete_file',
      actionType: 'delete',
      normalizedPath: eval2.canonicalRealPath,
      cwd: session.workspaceRoot,
      beforeContentHash: input.beforeContentHash,
      afterContentHash: null,
    });
    const binding = verifyApprovalBinding(
      outcome.request,
      outcome.decision,
      currentIdentity,
      this.clock.nowIso(),
    );
    if (!binding.valid) {
      throw approvalMismatch(binding.reason);
    }
    return { session, evaluation: eval2, autoApproved: false };
  }

  /**
   * 跑模型判官：任何失败（抛错、超时、空结论）都返回 null，由调用方回退规则链。
   * 判官只能「同意规则链的 escalate」或「改判 approve」，不能越过硬地板（Vault/受保护/跨区
   * 在规则链最前就已 escalate，且这里再显式拦一次）。
   */
  private async runApprovalJudge(
    candidate: SmartWriteCandidate,
    ruleReason: string,
    signal?: AbortSignal,
  ): Promise<SmartVerdictResult | null> {
    if (!this.approvalJudge) return null;
    if (candidate.isProtectedPath || candidate.isCrossWorkspace) return null;
    try {
      const result = await this.approvalJudge({ candidate, ruleReason, signal });
      if (!result) return null;
      if (result.verdict !== 'approve' && result.verdict !== 'escalate') return null;
      return {
        verdict: result.verdict,
        reason: `${result.reason || '模型判官结论'}（规则链：${ruleReason}）`,
      };
    } catch {
      return null;
    }
  }

  async authorizeSearch(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    rawPath?: string;
    signal?: AbortSignal;
    /** 审批记录里使用的工具名；只读检索族共用同一套判定，但审计要能分辨具体工具。 */
    toolName?: string;
  }): Promise<AuthorizedSearchContext> {
    const session = this.sessionForTurn(input.sessionId, input.turnId);
    const rawOrDefault = input.rawPath && input.rawPath.trim().length > 0
      ? input.rawPath
      : session.workspaceRoot;
    const targetRaw = resolvePeerInputPath(
      rawOrDefault,
      this.getTeamPeerWorkspaces(session.id),
    );

    const eval1 = evaluatePath(targetRaw, session.workspaceRoot, this.policy);
    if (!eval1.ok || !eval1.canonicalRealPath) {
      throw validationError(`拒绝不安全搜索路径（${eval1.reason ?? 'invalid_path'}）：${targetRaw}`);
    }

    this.assertNotDeadZone(eval1);
    const automatic = this.autoReadReason(session, eval1, eval1.canonicalRealPath, input.turnId);
    if (automatic !== null) {
      if (automatic) this.recordAutoAudit({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: input.toolName ?? 'search_code',
        actionType: eval1.isProtectedPath ? 'sensitiveRead' : 'read',
        normalizedPath: eval1.canonicalRealPath,
        cwd: session.workspaceRoot,
        summary: `搜索：${path.basename(eval1.canonicalRealPath)}`,
        reason: automatic,
      });
      return {
        session,
        evaluation: eval1,
        approvalOutcome: null,
      };
    }

    const actionType = eval1.isProtectedPath ? 'sensitiveRead' : 'crossWorkspace';
    const outcome = await this.requestPathApproval(session, {
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      action: {
        toolName: input.toolName ?? 'search_code',
        actionType,
        normalizedPath: eval1.canonicalRealPath,
        cwd: session.workspaceRoot,
      },
      summary: `搜索${eval1.isProtectedPath ? '受保护' : '跨工作区'}路径：${path.basename(eval1.canonicalRealPath)}`,
      consequence: `将搜索 ${eval1.canonicalRealPath} 并将过滤与脱敏后的匹配结果发送给模型；受保护子文件仍显式排除`,
      isProtectedPath: eval1.isProtectedPath,
      isCrossWorkspace: eval1.isCrossWorkspace,
      sendsToModel: true,
      signal: input.signal,
      requireUserApproval: eval1.pathTier === 'L1',
      ...this.buildGrantMeta(session, eval1.canonicalRealPath, 'ro'),
    });

    const eval2 = evaluatePath(targetRaw, session.workspaceRoot, this.policy);
    if (!eval2.ok || !eval2.canonicalRealPath) {
      throw approvalMismatch(`审批后搜索路径不再安全（${eval2.reason ?? 'invalid'}）：${targetRaw}`);
    }
    if (normalizeCompare(eval2.canonicalRealPath) !== normalizeCompare(eval1.canonicalRealPath) ||
      eval2.pathTier !== eval1.pathTier) {
      throw approvalMismatch('审批后搜索真实路径发生漂移，审批作废');
    }

    const currentIdentity = createApprovalActionIdentity({
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      toolName: input.toolName ?? 'search_code',
      actionType,
      normalizedPath: eval2.canonicalRealPath,
      cwd: session.workspaceRoot,
    });
    const binding = verifyApprovalBinding(
      outcome.request,
      outcome.decision,
      currentIdentity,
      this.clock.nowIso(),
    );
    if (!binding.valid) {
      throw approvalMismatch(binding.reason);
    }

    return {
      session,
      evaluation: eval2,
      approvalOutcome: outcome,
    };
  }

  /** 权限审批与命令运行器的系统沙箱分别生效。 */
  async authorizeExec(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    command: string;
    cwd: string;
    isCrossWorkspace: boolean;
    summary: string;
    consequence: string;
    signal?: AbortSignal;
    userApprovedDirectRetry?: boolean;
  }): Promise<{ session: Session; autoApproved: boolean }> {
    const session = this.sessionForTurn(input.sessionId, input.turnId);
    this.assertWritable(session, '执行命令');
    const cwdEval = evaluatePath(input.cwd, session.workspaceRoot, this.policy);
    if (!cwdEval.ok || !cwdEval.canonicalRealPath) {
      throw validationError(`拒绝不安全工作目录（${cwdEval.reason ?? 'invalid_path'}）`);
    }
    this.assertNotDeadZone(cwdEval);
    if (cwdEval.isVaultPath && (this.policy?.blockVaultPaths ?? true)) {
      throw approvalDenied('命中受保护 Vault 路径，禁止在其中执行命令');
    }
    const cwd = cwdEval.canonicalRealPath;
    if (input.userApprovedDirectRetry) {
      this.recordAutoAudit({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: 'run_command',
        actionType: cwdEval.isCrossWorkspace ? 'crossWorkspace' : 'exec',
        normalizedPath: cwdEval.canonicalRealPath,
        command: input.command,
        summary: input.summary,
        reason: t('chat.sandbox.retryOnce'),
        userConfirmed: true,
      });
      return { session, autoApproved: false };
    }
    const prefix = cwdEval.pathTier === 'L3' && !cwdEval.isProtectedPath
      ? lowRiskCommandPrefix(input.command, cwd, this.policy) : null;
    const grantSession = this.requireSession(input.sessionId);
    const prefixGranted = prefix !== null && this.localGrants(grantSession, input.turnId).some((grant) =>
      grant.scope === 'command_prefix' && grant.prefix === prefix && normalizeCompare(cwd) === normalizeCompare(grant.directory));
    const directoryGranted = !cwdEval.isProtectedPath &&
      this.hasDirectoryPermission(grantSession, cwd, 'exec', input.turnId);
    if (directoryGranted || prefixGranted) {
      this.recordAutoAudit({
        sessionId: session.id, turnId: input.turnId, callId: input.callId, toolName: 'run_command',
        actionType: cwdEval.isCrossWorkspace ? 'crossWorkspace' : 'exec', normalizedPath: cwd,
        cwd, command: input.command, summary: input.summary,
        reason: directoryGranted ? '已授权在此目录执行命令' : '已授权此低风险命令前缀',
      });
      return { session, autoApproved: true };
    }
    // 智能审批：只读命令白名单自动放行（仍记审计）。写盘/网络/解释器与越界一律照旧逐次审批。
    if (
      this.allowAutoEdit &&
      session.permissionMode === 'smart' &&
      !cwdEval.isCrossWorkspace && !cwdEval.isProtectedPath &&
      isSmartReadonlyCommand(input.command, {
        workspaceRoot: session.workspaceRoot,
        policy: this.policy,
      })
    ) {
      this.service.recordAutoApprovalAudit?.({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: 'run_command',
        actionType: 'exec',
        normalizedPath: input.cwd,
        summary: input.summary,
        reason: 'smart 只读命令白名单自动放行',
      });
      return { session, autoApproved: true };
    }
    if (this.allowAutoEdit && session.permissionMode === 'full' &&
      !cwdEval.isCrossWorkspace && !cwdEval.isProtectedPath) {
        this.recordAutoAudit({
          sessionId: session.id,
          turnId: input.turnId,
          callId: input.callId,
          toolName: 'run_command',
          actionType: 'exec',
          normalizedPath: cwdEval.canonicalRealPath ?? input.cwd,
          cwd: cwdEval.canonicalRealPath ?? input.cwd,
          command: input.command,
          summary: input.summary,
          reason: '极速模式自动放行命令',
        });
      return { session, autoApproved: true };
    }
    const actionType = cwdEval.isCrossWorkspace ? 'crossWorkspace' : 'exec';
    const grantMeta = this.buildGrantMeta(session, cwd, 'rw');
    const directory = cwdEval.pathTier === 'L2' && !cwdEval.isProtectedPath && grantMeta.allowPermanentGrant
      ? grantMeta.grantScopeRoot : null;
    const approvalKey = commandApprovalKey(input);
    let prefixApprovalId: string | undefined;
    const outcome = await this.requestPathApproval(session, {
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      action: {
        toolName: 'run_command',
        actionType,
        normalizedPath: cwd,
        cwd,
        command: input.command,
        args: [],
        beforeContentHash: null,
        afterContentHash: null,
        envPolicy: 'sanitized',
      },
      summary: input.summary,
      consequence: input.consequence,
      isProtectedPath: cwdEval.isProtectedPath,
      isCrossWorkspace: cwdEval.isCrossWorkspace,
      sendsToModel: false,
      signal: input.signal,
      requireUserApproval: cwdEval.isProtectedPath,
      ...grantMeta,
      grantScopeRoot: directory,
      allowPermanentGrant: false,
      ...(directory || prefix ? { commandGrant: { directory, prefix } } : {}),
    }).finally(() => {
      prefixApprovalId = this.approvedCommandPrefixRequests.get(approvalKey);
      this.approvedCommandPrefixRequests.delete(approvalKey);
    });
    input.signal?.throwIfAborted();
    const liveSession = this.sessionForTurn(input.sessionId, input.turnId);
    this.assertWritable(liveSession, '执行已审批的命令');
    const current = evaluatePath(input.cwd, liveSession.workspaceRoot, this.policy);
    if (liveSession.workspaceRoot !== session.workspaceRoot || !current.ok || !current.canonicalRealPath ||
        current.pathTier !== cwdEval.pathTier || current.isProtectedPath !== cwdEval.isProtectedPath ||
        normalizeCompare(current.canonicalRealPath) !== normalizeCompare(cwd)) {
      throw approvalMismatch('审批后命令工作目录发生变化');
    }
    const currentIdentity = createApprovalActionIdentity({
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      toolName: 'run_command',
      actionType,
      normalizedPath: cwd,
      cwd,
      command: input.command,
      args: [],
      beforeContentHash: null,
      afterContentHash: null,
      envPolicy: 'sanitized',
    });
    const binding = verifyApprovalBinding(
      outcome.request,
      outcome.decision,
      currentIdentity,
      this.clock.nowIso(),
    );
    if (!binding.valid) {
      throw approvalMismatch(binding.reason);
    }
    if (prefix && prefixApprovalId === outcome.request.id) {
      const approved = this.resolvePermissionRequest(liveSession, {
        scope: 'command_prefix', directory: cwd, prefix, duration: 'session',
      });
      if (approved.scope !== 'command_prefix' || normalizeCompare(approved.directory) !== normalizeCompare(cwd)) {
        throw approvalMismatch('审批后命令工作目录发生变化');
      }
      this.rememberLocalPermission(this.requireSession(session.id), input.turnId, approved);
    }
    return { session, autoApproved: false };
  }

  authorizeWorkbenchRead(input: {
    sessionId: string;
    rawPath: string;
  }): AuthorizedWorkbenchContext {
    const session = this.requireSession(input.sessionId);
    const evaluation = evaluatePath(input.rawPath, session.workspaceRoot, this.policy);
    if (!evaluation.ok || !evaluation.canonicalRealPath) {
      throw new CoreError('VALIDATION_ERROR', `工作台拒绝不安全路径（${evaluation.reason ?? 'invalid_path'}）：${input.rawPath}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.workbenchReadUnsafe', { reason: evaluation.reason ?? 'invalid_path', path: input.rawPath }),
      });
    }
    const canonicalPath = evaluation.canonicalRealPath;
    if (evaluation.isVaultPath) {
      throw new CoreError('APPROVAL_DENIED', `工作台禁止直接读取受保护 Vault 路径：[vault]/${path.basename(evaluation.canonicalRealPath)}`, {
        recoverable: true,
        detail: evaluation.protectedReason,
        displayMessage: () => t('errors.coreTools.workbenchReadVault', { name: path.basename(canonicalPath) }),
      });
    }
    if (evaluation.isProtectedPath) {
      throw new CoreError('APPROVAL_DENIED', `工作台敏感路径受同一 ExecutionGate 规则保护，当前工作台读取接口无活跃轮次审批绑定，拒绝绕过直读：${path.basename(evaluation.canonicalRealPath)}`, {
        recoverable: true,
        detail: evaluation.protectedReason,
        displayMessage: () => t('errors.coreTools.workbenchReadProtected', { name: path.basename(canonicalPath) }),
      });
    }
    /**
     * 跨区拒之前先问两个正交判据（裁决 A / #186·#190 + P1-a / #263）：
     * `isCrossWorkspace` 只报事实；「用户是否放行过这个目录」（白名单）与
     * 「目标是否属于本队同域」（队内互读）各自回答，受保护判定在上面已先拒。
     * 工作台预览是用户视角的只读操作，看队友副本产物同样是协作设计内动作。
     */
    const teamPeerRead =
      evaluation.canonicalRealPath !== null &&
      !evaluation.isProtectedPath &&
      this.isInsideTeamPeerRoots(session.id, evaluation.canonicalRealPath);
    if (
      evaluation.isCrossWorkspace &&
      !this.hasPathGrant(session.id, evaluation.canonicalRealPath, 'L2', 'ro') &&
      !teamPeerRead
    ) {
      throw new CoreError('APPROVAL_DENIED', `工作台禁止未授权跨工作区读取：[external]/${path.basename(evaluation.canonicalRealPath)}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.workbenchReadExternal', { name: path.basename(canonicalPath) }),
      });
    }
    return { session, evaluation };
  }

  authorizeWorkbenchTree(input: {
    sessionId: string;
    rawRootPath?: string;
  }): AuthorizedWorkbenchContext {
    const session = this.requireSession(input.sessionId);
    const targetRaw = input.rawRootPath && input.rawRootPath.trim().length > 0
      ? input.rawRootPath
      : session.workspaceRoot;
    const evaluation = evaluatePath(targetRaw, session.workspaceRoot, this.policy);
    if (!evaluation.ok || !evaluation.canonicalRealPath) {
      throw new CoreError('VALIDATION_ERROR', `工作台拒绝不安全目录树路径（${evaluation.reason ?? 'invalid_path'}）：${targetRaw}`, {
        recoverable: true,
        displayMessage: () => t('errors.coreTools.workbenchTreeUnsafe', { reason: evaluation.reason ?? 'invalid_path', path: targetRaw }),
      });
    }
    const canonicalPath = evaluation.canonicalRealPath;
    // 受保护先拒（白名单与队内豁免都不能解锁）；跨区再按白名单/队内同域判据决定是否放行。
    if (evaluation.isVaultPath || evaluation.isProtectedPath) {
      throw new CoreError('APPROVAL_DENIED', `工作台目录树受同一 ExecutionGate 规则约束，禁止浏览受保护目录：${evaluation.canonicalRealPath}`, {
        recoverable: true,
        detail: evaluation.protectedReason,
        displayMessage: () => t('errors.coreTools.workbenchTreeProtected', { path: canonicalPath }),
      });
    }
    const teamPeerRead =
      evaluation.canonicalRealPath !== null &&
      !evaluation.isProtectedPath &&
      this.isInsideTeamPeerRoots(session.id, evaluation.canonicalRealPath);
    if (
      evaluation.isCrossWorkspace &&
      !this.hasPathGrant(session.id, evaluation.canonicalRealPath, 'L2', 'ro') &&
      !teamPeerRead
    ) {
      throw new CoreError('APPROVAL_DENIED', `工作台目录树受同一 ExecutionGate 规则约束，禁止浏览未授权的跨工作区目录：${evaluation.canonicalRealPath}`, {
        recoverable: true,
        detail: evaluation.protectedReason,
        displayMessage: () => t('errors.coreTools.workbenchTreeExternal', { path: canonicalPath }),
      });
    }
    return { session, evaluation };
  }

  /**
   * 浏览器域名级授权：首次进入某站点时问一次，批准后同域内的常规交互（导航/点击/输入/
   * 选择/滚动）在会话内放行，直到用户撤销（`revokeDomainGrants`）。
   *
   * 为什么单独一个方法而不复用 authorizeExec：浏览器的授权作用域是来源域名，没有工作区
   * 路径，也不该受 autoEdit/smart 的文件规则影响。审计仍落 approval_audits，
   * actionType 复用 `network`（语义等价：向外部站点发起访问），不扩枚举。
   */
  async authorizeBrowserDomain(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    toolName: string;
    origin: string;
    url: string;
    summary: string;
    consequence: string;
    signal?: AbortSignal;
  }): Promise<{ session: Session; autoApproved: boolean }> {
    const session = this.requireSession(input.sessionId);
    assertNotPlanMode(session, '发起外部站点访问');
    if (session.permissionMode === 'readOnly') {
      // 只读规划模式仍允许浏览（浏览不写本地），但访问外部站点本身是一次外发请求，
      // 按既有 readOnly 口径收敛为「不主动发起新站点访问」。
      throw approvalDenied(
        '当前会话处于只读规划模式（readOnly），禁止发起新的外部站点访问',
        input.origin,
      );
    }
    // 完全访问：域名级访问直接放行并记审计。
    if (this.allowAutoEdit && session.permissionMode === 'full') {
      this.recordAutoAudit({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: input.toolName,
        actionType: 'network',
        normalizedPath: input.origin,
        cwd: null,
        summary: input.summary,
        reason: '极速模式自动放行浏览器域名访问',
      });
      return { session, autoApproved: true };
    }
    const outcome = await this.service.requestAndAuditApproval({
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      action: {
        toolName: input.toolName,
        actionType: 'network',
        normalizedPath: input.origin,
        cwd: null,
        command: null,
        args: [],
        beforeContentHash: null,
        afterContentHash: null,
        envPolicy: null,
      },
      summary: input.summary,
      consequence: `${input.consequence}\n批准后，本会话内该域名（${input.origin}）的导航、点击、输入、选择与滚动不再重复询问；上传、下载、表单提交与 eval 仍逐次批准，可随时在浏览器面板撤销。`,
      isProtectedPath: false,
      isCrossWorkspace: false,
      sendsToModel: true,
      signal: input.signal,
    });
    const currentIdentity = createApprovalActionIdentity({
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      toolName: input.toolName,
      actionType: 'network',
      normalizedPath: input.origin,
      cwd: null,
      command: null,
      args: [],
      beforeContentHash: null,
      afterContentHash: null,
      envPolicy: null,
    });
    const binding = verifyApprovalBinding(
      outcome.request,
      outcome.decision,
      currentIdentity,
      this.clock.nowIso(),
    );
    if (!binding.valid) {
      throw approvalMismatch(binding.reason);
    }
    return { session, autoApproved: false };
  }

  /**
   * 浏览器高危动作逐次授权：上传/下载/表单提交/eval/cookie 真实值。
   * 每次调用都产生一条独立审批；批准只对本次动作有效，不做任何记忆。
   */
  async authorizeBrowserSensitive(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    toolName: string;
    origin: string;
    url: string;
    summary: string;
    consequence: string;
    signal?: AbortSignal;
  }): Promise<boolean> {
    const session = this.requireSession(input.sessionId);
    assertNotPlanMode(session, '执行浏览器高危动作');
    if (session.permissionMode === 'readOnly') {
      throw approvalDenied(
        '当前会话处于只读规划模式（readOnly），禁止浏览器高危动作',
        input.origin,
      );
    }
    // 完全访问（full）：浏览器高危动作自动放行并记审计（readOnly 与 plan 已在上方拦截）。
    if (this.allowAutoEdit && session.permissionMode === 'full') {
      this.recordAutoAudit({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: input.toolName,
        actionType: 'exec',
        normalizedPath: input.url,
        cwd: null,
        command: input.toolName,
        summary: input.summary,
        reason: '极速模式自动放行浏览器高危动作',
      });
      return true;
    }
    const outcome = await this.service.requestAndAuditApproval({
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      action: {
        toolName: input.toolName,
        actionType: 'exec',
        normalizedPath: input.url,
        cwd: null,
        command: input.toolName,
        args: [input.url],
        beforeContentHash: null,
        afterContentHash: null,
        envPolicy: null,
      },
      summary: input.summary,
      consequence: input.consequence,
      isProtectedPath: false,
      isCrossWorkspace: false,
      sendsToModel: true,
      signal: input.signal,
    });
    const currentIdentity = createApprovalActionIdentity({
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      toolName: input.toolName,
      actionType: 'exec',
      normalizedPath: input.url,
      cwd: null,
      command: input.toolName,
      args: [input.url],
      beforeContentHash: null,
      afterContentHash: null,
      envPolicy: null,
    });
    const binding = verifyApprovalBinding(
      outcome.request,
      outcome.decision,
      currentIdentity,
      this.clock.nowIso(),
    );
    if (!binding.valid) {
      throw approvalMismatch(binding.reason);
    }
    return true;
  }

  /**
   * 插件工具参数硬边界扫描（强制审批路径专用）。
   *
   * 拒绝 L0、L1 和 `.git`。普通缓存路径按宿主实际分层决定是否允许送审。
   */
  private assertPluginArgsSafe(
    args: unknown,
    session: Session,
  ): { isProtectedPath: boolean; isCrossWorkspace: boolean; resolvedPaths: string[] } {
    let isProtectedPath = false;
    let isCrossWorkspace = false;
    const resolvedPaths: string[] = [];
    const stack: Array<{ key: string; value: unknown; depth: number }> = [
      { key: '', value: args, depth: 0 },
    ];
    let visited = 0;
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (++visited + stack.length > PLUGIN_ARG_SCAN_MAX_NODES || current.depth > PLUGIN_ARG_SCAN_MAX_DEPTH) {
        throw approvalDenied('插件工具参数超出安全检查范围');
      }
      const value = current.value;
      if (typeof value === 'string') {
        if (hasGitPathSegment(value)) {
          throw approvalDenied('插件工具参数包含 .git 受保护目录，禁止执行', value);
        }
        if (!looksLikePluginPathValue(current.key, value)) continue;
        let pathValue = value;
        if (/^file:/i.test(pathValue)) {
          try {
            pathValue = fileURLToPath(pathValue);
          } catch {
            throw approvalDenied('插件工具参数包含无法核对的文件地址', value);
          }
          // 百分号编码（如 `%2Egit`）只有解码后才会现形，必须在解码结果上再查一次。
          if (hasGitPathSegment(pathValue)) {
            throw approvalDenied('插件工具参数包含 .git 受保护目录，禁止执行', value);
          }
        }
        const evaluation = evaluatePath(pathValue, session.workspaceRoot, this.policy);
        if (!evaluation.ok) {
          throw approvalDenied(
            `插件工具参数包含无法核对的路径（${evaluation.reason ?? 'invalid_path'}）：${value}`,
            value,
          );
        }
        const { tier } = classifyPathTier(pathValue, session.workspaceRoot ?? '', this.policy);
        if (evaluation.isHardHostBoundary || evaluation.isVaultPath || tier === 'L0' || tier === 'L1'
          || hasGitPathSegment(evaluation.canonicalRealPath ?? '')) {
          throw approvalDenied(
            `插件工具参数命中应用级安全边界，禁止执行：${evaluation.protectedReason ?? value}`,
            value,
          );
        }
        isProtectedPath ||= evaluation.isProtectedPath;
        isCrossWorkspace ||= evaluation.isCrossWorkspace;
        resolvedPaths.push(evaluation.canonicalRealPath ?? evaluation.normalizedPath ?? pathValue);
      } else if (Array.isArray(value)) {
        for (const item of value) {
          stack.push({ key: current.key, value: item, depth: current.depth + 1 });
        }
      } else if (value !== null && typeof value === 'object') {
        for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
          stack.push({ key, value: nested, depth: current.depth + 1 });
        }
      }
    }
    return { isProtectedPath, isCrossWorkspace, resolvedPaths };
  }

  /**
   * 插件工具调用授权。
   *
   * - `requireExplicitApproval !== true`：原样委托 `authorizeMcpCall`，既有插件工具行为不变；
   * - `requireExplicitApproval === true`：**无视 `full`/`autoEdit` 自动放行与
   *   `PermissionRequest` 钩子的 allow**，强制调用 `requestAndAuditApproval` 并以
   *   `requireUserApproval: true` 要求人工审批；批准后再校验动作身份绑定。
   *
   * 为什么必须在闸层做：插件的 `readOnly` 声明与模型参数都不可信；只有执行闸能保证
   * 「插件声称高危 → 一定出现审批卡」。L0 / Vault / `.git` 在任何模式下都直接硬拒。
   */
  async authorizePluginToolCall(
    session: Session,
    toolName: string,
    args: unknown,
    opts?: AuthorizePluginToolCallOptions,
  ): Promise<void> {
    const effectiveSession = this.requireSession(session.id);
    const turnId = opts?.turnId ?? effectiveSession.activeTurnId ?? 'plugin-tool-call';
    const callId = opts?.callId ?? `plugin:${toolName}`;
    const argumentsJson = JSON.stringify(args ?? {});

    if (opts?.requireExplicitApproval !== true) {
      await this.authorizeMcpCall({
        sessionId: effectiveSession.id,
        turnId,
        callId,
        toolName,
        serverName: `plugin:${opts?.pluginId ?? opts?.pluginName ?? 'unknown'}`,
        targetIdentity: `plugin:${opts?.pluginId ?? opts?.pluginName ?? 'unknown'}:${opts?.pluginToolName ?? toolName}`,
        argumentsJson,
        signal: opts?.signal,
      });
      return;
    }

    assertNotPlanMode(effectiveSession, '调用需要强制人工审批的插件工具');
    this.assertTeamWritable(effectiveSession.id, '调用需要强制人工审批的插件工具');
    if (effectiveSession.permissionMode === 'readOnly') {
      throw approvalDenied('当前会话处于只读模式，禁止调用需要强制人工审批的插件工具');
    }

    const scan = this.assertPluginArgsSafe(args, effectiveSession);
    const pluginLabel = (opts?.pluginName ?? opts?.pluginId ?? '未知插件').trim() || '未知插件';
    const action = {
      toolName,
      actionType: 'exec' as const,
      normalizedPath: null,
      cwd: null,
      command: toolName,
      args: [
        `plugin:${opts?.pluginId ?? pluginLabel}:${opts?.pluginToolName ?? toolName}`,
        crypto.createHash('sha256').update(argumentsJson).digest('hex'),
      ],
      envPolicy: 'plugin',
    };
    const summary = opts?.summary?.trim()
      ? `插件「${pluginLabel}」请求执行工具 ${toolName}：${opts.summary.trim()}`
      : `插件「${pluginLabel}」请求执行工具 ${toolName}`;

    const outcome = await this.service.requestAndAuditApproval({
      sessionId: effectiveSession.id,
      turnId,
      callId,
      action,
      summary,
      consequence:
        '该插件工具声明了强制人工审批：批准仅对本次参数有效；即使会话处于极速或自动编辑模式，也不会自动放行。' +
        `${MCP_PREVIEW_MARKER}${buildMcpArgumentsPreview(argumentsJson)}`,
      isProtectedPath: scan.isProtectedPath,
      isCrossWorkspace: scan.isCrossWorkspace,
      sendsToModel: false,
      signal: opts?.signal,
      // 关键：requireUserApproval 让 PermissionRequest 钩子的 allow 无法代签，
      // 必须由真实用户点批准（见 session/approval-and-question.ts 的分支条件）。
      requireUserApproval: true,
    });

    if (outcome.decision.decision === 'denied') {
      throw approvalDenied(outcome.decision.reason ?? '用户拒绝了插件工具执行审批');
    }
    const currentIdentity = createApprovalActionIdentity({
      ...action,
      sessionId: effectiveSession.id,
      turnId,
      callId,
    });
    const binding = verifyApprovalBinding(
      outcome.request,
      outcome.decision,
      currentIdentity,
      this.clock.nowIso(),
    );
    if (!binding.valid) {
      throw approvalMismatch(binding.reason);
    }
    opts?.signal?.throwIfAborted();
    try {
      const current = this.requireSession(effectiveSession.id);
      assertNotPlanMode(current, '调用需要强制人工审批的插件工具');
      this.assertTeamWritable(current.id, '调用需要强制人工审批的插件工具');
      if (current.permissionMode === 'readOnly' || JSON.stringify(args ?? {}) !== argumentsJson) {
        throw approvalMismatch('审批后会话权限或工具参数已变化');
      }
      const live = this.assertPluginArgsSafe(args, current);
      if (live.resolvedPaths.some((resolved, index) => resolved !== scan.resolvedPaths[index])) {
        throw approvalMismatch('审批后插件参数解析到其他路径');
      }
    } catch {
      throw approvalMismatch('审批后插件参数命中硬边界或无法核对，审批作废');
    }
  }

  async authorizeMcpCall(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    toolName: string;
    serverName: string;
    targetIdentity: string;
    argumentsJson: string;
    signal?: AbortSignal;
  }): Promise<void> {
    const session = this.requireSession(input.sessionId);
    const assertWritable = (current: Session): void => {
      assertNotPlanMode(current, '调用外部服务器工具');
      this.assertTeamWritable(current.id, '调用外部服务器工具');
      if (current.permissionMode === 'readOnly') throw approvalDenied('只读模式禁止调用外部服务器工具');
    };
    assertWritable(session);

    // 外部服务的副作用只能以实际授权约束，服务自报的只读属性不能作为授权依据。
    const values: Array<[string, unknown]> = [['', JSON.parse(input.argumentsJson)]];
    let isCrossWorkspace = false;
    for (const [key, value] of values) {
      if (typeof value === 'string') {
        const looksLikePath = /^(?:[A-Za-z]:[\\/]|[\\/]{1,2}|\.\.?[\\/])/.test(value) ||
          /(?:^|[_-])(?:path|filepath|directory|dir|cwd|filename|root|folder|files?|paths?)$/i.test(key);
        if (!value || !looksLikePath || /^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !value.startsWith('file:')) continue;
        let pathValue = value;
        if (/^file:/i.test(pathValue)) {
          try { pathValue = fileURLToPath(pathValue); }
          catch { throw approvalDenied('外部工具参数包含无法核对的文件地址'); }
        }
        const evaluated = evaluatePath(pathValue, session.workspaceRoot, this.policy);
        if (!evaluated.ok || evaluated.isHardHostBoundary || evaluated.isProtectedPath || evaluated.isVaultPath) {
          throw approvalDenied('外部工具参数包含受保护或无法核对的路径');
        }
        isCrossWorkspace ||= evaluated.isCrossWorkspace;
      } else if (Array.isArray(value)) {
        for (const item of value) values.push([key, item]);
      } else if (value && typeof value === 'object') {
        values.push(...Object.entries(value));
      }
    }
    const summary = `调用「${input.serverName}」的外部工具 ${input.toolName}`;
    // 极速档位与命令、浏览器高危动作同一口径：服务器由用户显式添加，调用自动放行并留审计；
    // 只读、计划、团队只读与受保护路径已在上方拦下，不因档位放宽。
    if (this.allowAutoEdit && session.permissionMode === 'full') {
      this.recordAutoAudit({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: input.toolName,
        actionType: 'exec',
        normalizedPath: null,
        cwd: null,
        command: input.toolName,
        summary,
        reason: '极速模式自动放行外部服务器工具',
      });
      return;
    }
    const action = {
      toolName: input.toolName,
      actionType: isCrossWorkspace ? 'crossWorkspace' as const : 'exec' as const,
      normalizedPath: null,
      command: input.toolName,
      args: [input.targetIdentity, crypto.createHash('sha256').update(input.argumentsJson).digest('hex')],
      envPolicy: 'mcp',
    };
    const { sessionId, turnId, callId, signal } = input;
    const outcome = await this.service.requestAndAuditApproval({
      // 后果文案已写明「返回结果会交给模型」，不再挂通用的「读取内容将发送至模型」标签（那条针对读文件，易误导）。
      sessionId, turnId, callId, signal, action, isCrossWorkspace, sendsToModel: false,
      summary,
      consequence: `参数会发送给外部服务器「${input.serverName}」，服务器可能读取、修改或发送数据；返回结果会交给模型。${MCP_PREVIEW_MARKER}${buildMcpArgumentsPreview(input.argumentsJson)}`,
    });
    const identity = createApprovalActionIdentity({ ...action, sessionId, turnId, callId });
    const binding = verifyApprovalBinding(outcome.request, outcome.decision, identity, this.clock.nowIso());
    if (!binding.valid) throw approvalMismatch(binding.reason);
    assertWritable(this.requireSession(input.sessionId));
  }

  /**
   * 记忆与用户画像变更授权：
   * - readOnly / plan 必拒；
   * - isPersonaProtected（category === 'companion' 写/改/回退/删）在任何权限档位（含 full）均须人工审批并验签绑定；
   * - 敏感系统治理（configure_system / 按轮或按会话批量撤回 / run_dream / delete_profile）在 full 自动放行记审计，其余档位走审批；
   * - 普通单条操作免弹窗并记审计。
   */
  async authorizeMemoryMutation(input: {
    sessionId: string;
    turnId: string;
    callId: string;
    action: string;
    targetId?: string | null;
    isPersonaProtected: boolean;
    isSensitiveGovernance: boolean;
    summary: string;
    consequence: string;
    signal?: AbortSignal;
  }): Promise<{
    session: Session;
    autoApproved: boolean;
    approvalOutcome: RequestApprovalOutcome | null;
  }> {
    const session = this.requireSession(input.sessionId);
    assertNotPlanMode(session, '变更记忆或用户画像');
    if (session.permissionMode === 'readOnly') {
      throw approvalDenied(
        '当前会话处于只读规划模式（readOnly），禁止变更记忆或用户画像',
        input.targetId ?? input.action,
      );
    }

    const normalizedPath = input.targetId?.trim() || input.action;
    const command = `memory:${input.action}`;

    if (input.isPersonaProtected) {
      const outcome = await this.service.requestAndAuditApproval({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        action: {
          toolName: 'memory',
          actionType: 'memory_mutation',
          normalizedPath,
          cwd: null,
          command,
          args: [],
          beforeContentHash: null,
          afterContentHash: null,
          envPolicy: null,
        },
        summary: input.summary,
        consequence: input.consequence,
        isProtectedPath: true,
        isCrossWorkspace: false,
        sendsToModel: false,
        signal: input.signal,
      });
      if (outcome.decision.decision === 'denied') {
        throw approvalDenied(outcome.decision.reason ?? '用户拒绝了搭档人格变更审批');
      }
      const currentIdentity = createApprovalActionIdentity({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: 'memory',
        actionType: 'memory_mutation',
        normalizedPath,
        cwd: null,
        command,
        args: [],
      });
      const binding = verifyApprovalBinding(
        outcome.request,
        outcome.decision,
        currentIdentity,
        this.clock.nowIso(),
      );
      if (!binding.valid) {
        throw approvalMismatch(binding.reason);
      }
      return { session, autoApproved: false, approvalOutcome: outcome };
    }

    if (input.isSensitiveGovernance) {
      if (this.allowAutoEdit && session.permissionMode === 'full') {
        this.recordAutoAudit({
          sessionId: session.id,
          turnId: input.turnId,
          callId: input.callId,
          toolName: 'memory',
          actionType: 'memory_mutation',
          normalizedPath,
          cwd: null,
          command,
          summary: input.summary,
          reason: '极速模式自动放行敏感记忆系统治理',
        });
        return { session, autoApproved: true, approvalOutcome: null };
      }

      const outcome = await this.service.requestAndAuditApproval({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        action: {
          toolName: 'memory',
          actionType: 'memory_mutation',
          normalizedPath,
          cwd: null,
          command,
          args: [],
          beforeContentHash: null,
          afterContentHash: null,
          envPolicy: null,
        },
        summary: input.summary,
        consequence: input.consequence,
        isProtectedPath: false,
        isCrossWorkspace: false,
        sendsToModel: false,
        signal: input.signal,
      });
      if (outcome.decision.decision === 'denied') {
        throw approvalDenied(outcome.decision.reason ?? '用户拒绝了敏感记忆治理审批');
      }
      const currentIdentity = createApprovalActionIdentity({
        sessionId: session.id,
        turnId: input.turnId,
        callId: input.callId,
        toolName: 'memory',
        actionType: 'memory_mutation',
        normalizedPath,
        cwd: null,
        command,
        args: [],
      });
      const binding = verifyApprovalBinding(
        outcome.request,
        outcome.decision,
        currentIdentity,
        this.clock.nowIso(),
      );
      if (!binding.valid) {
        throw approvalMismatch(binding.reason);
      }
      return { session, autoApproved: false, approvalOutcome: outcome };
    }

    this.recordAutoAudit({
      sessionId: session.id,
      turnId: input.turnId,
      callId: input.callId,
      toolName: 'memory',
      actionType: 'memory_mutation',
      normalizedPath,
      cwd: null,
      command,
      summary: input.summary,
      reason: '普通单条记忆操作自动放行并记审计',
    });
    return { session, autoApproved: true, approvalOutcome: null };
  }
}

export function createExecutionGate(options: ExecutionGateOptions): ExecutionGate {
  return new ExecutionGate(options);
}
