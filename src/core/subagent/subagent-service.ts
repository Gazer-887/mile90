import type {
  ApprovalAuditRecord,
  ApprovalRequest,
  CollaborationModelChoice,
  CollaborationScope,
  ModelTarget,
  Message,
  SaveSubagentProfileInput,
  Session,
  SubagentDefaultRelation,
  SubagentEvent,
  SubagentPendingApproval,
  SubagentProfile,
  SubagentPromoteDraft,
  SubagentRunRecord,
  SubagentRunStatus,
  SubagentScope,
  SubagentTier,
  SubagentUsageItem,
  Team,
  TeamAddMemberInput,
  TeamMember,
  UsageRecord,
  UsageTotals,
} from '../../shared/contracts.js';
import type { ClockPort } from '../clock.js';
import { systemClock } from '../clock.js';
import type { CollaborationLibrary, ToolProfileSnapshot } from '../collaboration-library.js';
import { redactCredentialUrls, redactSensitiveText } from '../security/redactor.js';
import type { SkillRegistry } from '../skills/skill-registry.js';
import type { HookEngine } from '../hooks/hook-engine.js';
import { isCoreError, notFound, unsupported, validationError } from '../errors.js';
import type { CreateSubagentRunStorageInput, UpdateSubagentRunStorageInput } from '../sqlite-storage.js';
import {
  assertValidSubagentSlug,
  type AgentProfileStore,
  SUBAGENT_SLUG_REGEX,
} from './agent-profile-store.js';

export interface SubagentSessionRunner {
  runTurn(input: {
    sessionId: string;
    text: string;
    modelId?: string | null;
    providerId?: string | null;
    model?: CollaborationModelChoice | null;
    coordinatorModel?: ModelTarget;
  }): Promise<{ output: string } | void>;
  cancel(sessionId: string): void;
  isRunning(sessionId: string): boolean;
  resolveModel?(sessionId: string, choice: CollaborationModelChoice): ModelTarget;
}

export interface SubagentStoragePort {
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
  listMessages(sessionId: string, turnId?: string): Message[];
  listUsageRecords(sessionId: string): UsageRecord[];
  listPendingApprovalAudits(sessionId: string): ApprovalAuditRecord[];
  getSessionLease(sessionId: string): { expiresAt: string } | null;
  recoverStaleSessionRuns(sessionId: string): boolean;

  createSubagentRun(input: CreateSubagentRunStorageInput): SubagentRunRecord;
  getSubagentRun(runId: string): SubagentRunRecord | null;
  getSubagentRunByChildSession(childSessionId: string): SubagentRunRecord | null;
  listSubagentRuns(parentSessionId: string): SubagentRunRecord[];
  listRunningSubagentRuns?(): SubagentRunRecord[];
  getAppState?(key: string): unknown;
  setAppState?(key: string, value: unknown): void;
  updateSubagentRun(runId: string, patch: UpdateSubagentRunStorageInput): SubagentRunRecord;
  getSubagentUsage(parentSessionId: string): {
    items: SubagentUsageItem[];
    total: UsageTotals;
  };
}

export interface SubagentTeamBridge {
  getTeamByCoordinatorSession(sessionId: string): Team | null;
  createTeam(input: { coordinatorSessionId: string; title: string; teamReadonly?: boolean }): Team;
  addMember(
    input: TeamAddMemberInput,
    options?: { spawnedByMemberId?: string | null; autoWake?: boolean },
  ): Promise<TeamMember>;
  getStatus(teamId: string): { team: Team; members: TeamMember[] };
}

export interface SubagentSessionPolicy {
  childSessionId: string;
  parentSessionId: string;
  tier: SubagentTier;
  agentSlug: string | null;
  agentName: string;
  enableWrite: boolean;
  enableMcp: boolean;
  systemPrompt: string | null;
  defaultSkills?: string[];
  workspaceRoot?: string | null;
}

export interface RunSubagentInput {
  parentSessionId: string;
  task: string;
  agentSlug?: string | null;
  agentName?: string | null;
  enableWrite?: boolean;
  enableMcp?: boolean;
  modelId?: string | null;
  providerId?: string | null;
  profileId?: string;
  model?: CollaborationModelChoice;
  coordinatorModel?: ModelTarget;
  suggestPromote?: boolean;
  systemPrompt?: string | null;
  signal?: AbortSignal;
}

export interface RunSubagentResult {
  ok: boolean;
  runId: string;
  childSessionId: string;
  tier: SubagentTier;
  agentSlug: string | null;
  agentName: string;
  status: SubagentRunStatus;
  output: string;
  suggestPromote: boolean;
  usage: SubagentUsageItem | null;
  routedToTeam?: boolean;
  teamId?: string;
  memberId?: string;
  memberName?: string;
}

export interface ToolProfileChangeInput {
  operation: 'create' | 'update' | 'delete';
  idOrSlug?: string;
  expectedRevision?: string;
  draft: Partial<Omit<SaveSubagentProfileInput, 'assetId' | 'assetScope' | 'workspaceRoot'>>;
}

export interface ToolProfileChange {
  before: ToolProfileSnapshot | null;
  after: SaveSubagentProfileInput | null;
  sourceScope: SubagentScope;
  assetScope: CollaborationScope;
  workspaceRoot: string | null;
}

export interface SubagentServiceOptions {
  storage: SubagentStoragePort;
  profileStore: AgentProfileStore;
  collaboration?: CollaborationLibrary;
  clock?: ClockPort;
  runner?: SubagentSessionRunner;
  teamService?: SubagentTeamBridge;
  getDefaultRelation?: () => SubagentDefaultRelation;
  onEvent?: (event: SubagentEvent) => void;
  getKnownApprovalRequest?: (approvalId: string) => ApprovalRequest | undefined;
  skillRegistry?: SkillRegistry | null;
  hookEngine?: HookEngine | null;
}

const SUGGEST_PROMOTE_HINT_RE = /专门负责|后续每次|立角色|以后都由|固定专员/;
const WRITE_TOOL_NAMES = new Set(['write_file', 'edit_file', 'delete_file', 'run_command']);

interface SpecialistTemplate {
  pattern: RegExp;
  name: string;
  slug: string;
  description: string;
  systemPrompt: string;
  defaultEnableWrite: boolean;
}

const SPECIALIST_TEMPLATES: readonly SpecialistTemplate[] = [
  {
    pattern: /审查|review|检查质量|边界|安全审计|audit|巡检/i,
    name: '代码审查专员',
    slug: 'code-reviewer',
    description: '负责代码质量审查、边界条件核查与风险提示，输出带文件与行号证据的审查结论。',
    systemPrompt: [
      '你是项目中的代码审查专员。',
      '职责：围绕改动或目标模块核查正确性、边界条件、并发/生命周期安全、类型与契约一致性。',
      '规范：优先通过只读检索与逐文件核对收集证据，仅汇报真实观察到的风险，不修改业务代码。',
      '输出：按严重程度分级列出结论，每条给出文件路径、行号或符号名及可执行修复建议。',
    ].join('\n'),
    defaultEnableWrite: false,
  },
  {
    pattern: /排查|诊断|定位|报错|bug|debug|故障|异常|失败/i,
    name: '问题排查专员',
    slug: 'issue-investigator',
    description: '负责定位异常根因、追踪调用链与状态流转，给出经验证的排查结论与修复方案。',
    systemPrompt: [
      '你是项目中的问题排查专员。',
      '职责：从报错表象出发，沿着调用链、数据流与边界条件定位根因，区分表象与根本原因。',
      '规范：结论必须有源码或运行输出依据，禁止猜测未核实的路径或行为。',
      '输出：简明陈述根因、触发条件、影响范围与最小修复建议。',
    ].join('\n'),
    defaultEnableWrite: false,
  },
  {
    pattern: /测试|test|vitest|单测|回归|覆盖|验收/i,
    name: '测试验证专员',
    slug: 'test-engineer',
    description: '负责设计、编写与运行自动化测试，核验正常路径、失败路径与边界回归。',
    systemPrompt: [
      '你是项目中的测试验证专员。',
      '职责：针对目标模块补齐核心路径与边界/失败路径测试，执行并核实测试通过。',
      '规范：严禁伪造断言或跳过真实检查，确保测试从真实入口出发并具备反对易验证能力。',
      '输出：列出新增或修改的测试文件、执行命令与实际通过/失败结果。',
    ].join('\n'),
    defaultEnableWrite: true,
  },
  {
    pattern: /重构|优化|迁移|改造|实现|编写|修复/i,
    name: '研发实现专员',
    slug: 'feature-engineer',
    description: '负责按工程规范实施模块开发、重构与缺陷修复，并完成对应最小验证。',
    systemPrompt: [
      '你是项目中的研发实现专员。',
      '职责：在明确边界内完成代码实现、局部重构或缺陷修复，保持模块职责单一与类型严密。',
      '规范：先读后改，遵循项目已有架构模式与编码规范，改动后执行对应检查验证。',
      '输出：说明改动文件、关键设计点及验证结果。',
    ].join('\n'),
    defaultEnableWrite: true,
  },
  {
    pattern: /文档|总结|整理|readme|design|changelog|汇报/i,
    name: '文档整理专员',
    slug: 'docs-specialist',
    description: '负责技术文档整理、接口说明梳理与事实核对，确保文档与代码实现一致。',
    systemPrompt: [
      '你是项目中的文档整理专员。',
      '职责：对照真实源码梳理架构、接口契约与使用说明，避免脱离实现的臆测。',
      '规范：保持结构清晰、术语统一、引用准确。',
      '输出：给出完整清晰的 Markdown 文档或整理结果。',
    ].join('\n'),
    defaultEnableWrite: true,
  },
  {
    pattern: /前端|界面|ui|样式|布局|css|组件|react|渲染/i,
    name: '前端界面专员',
    slug: 'frontend-ui',
    description: '负责前端组件实现、交互状态与视觉规范核查，保障响应式与一致性。',
    systemPrompt: [
      '你是项目中的前端界面专员。',
      '职责：遵循项目设计令牌与交互规范完成界面实现或审查，兼顾空态、异常态与窄窗适配。',
      '规范：不硬编码色值，保持视觉克制与无障碍语义完整。',
      '输出：说明组件改动、状态流与验证结论。',
    ].join('\n'),
    defaultEnableWrite: true,
  },
  {
    pattern: /调研|资料搜集|事实核对/,
    name: '资料调研专员', slug: 'research-analyst',
    description: '整理素材、来源和待核实事实。',
    systemPrompt: '从当前任务允许的来源收集素材。区分证据与推断，注明来源和不确定项。',
    defaultEnableWrite: false,
  },
  {
    pattern: /写作|撰稿|初稿/,
    name: '写作专员', slug: 'writer',
    description: '依据主题和已确认素材完成初稿。',
    systemPrompt: '根据委派任务提供完整初稿。保留受众、文风和已确认事实，标出需要补证之处。',
    defaultEnableWrite: false,
  },
  {
    pattern: /润色|编辑成稿|校稿/,
    name: '润色专员', slug: 'editor',
    description: '核对来源，修整结构与表达。',
    systemPrompt: '保留原意和已核实事实，修正结构、重复和表达问题。交付成稿及必要的事实疑点。',
    defaultEnableWrite: false,
  },
];

export function builtinSubagentProfiles(): SubagentProfile[] {
  return SPECIALIST_TEMPLATES.map((template) => ({
    slug: template.slug, name: template.name, description: template.description,
    systemPrompt: template.systemPrompt, scope: 'global', filePath: '',
    modelId: null, enableWrite: template.defaultEnableWrite, enableMcp: false,
    workspaceMode: 'inherit', autoMatch: false, relationMode: 'independent', updatedAt: '',
    assetId: `builtin:${template.slug}`, assetScope: { kind: 'global' },
    tags: template.defaultEnableWrite ? ['实现'] : ['只读'],
    builtin: true,
  }));
}

function sanitizeTeamMemberName(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\s@#]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function stripSpecificDetails(task: string): string {
  return task
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '')
    .replace(/(?:\/[\w.-]+)+/g, '')
    .replace(/\b[\w.-]+\.(?:ts|tsx|js|jsx|json|md|css|html|sql|py)\b/gi, '')
    .replace(/['"`][^'"`]{1,80}['"`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const DESCRIPTIVE_TROUBLESHOOT_EXCLUDE_RE =
  /无异常|未见异常|没有异常|未发现异常|异常小|异常大|异常值|不失败|未失败/g;

function matchSpecialistTemplate(
  intentText: string,
  usedWriteTools: boolean,
): SpecialistTemplate | undefined {
  for (const tpl of SPECIALIST_TEMPLATES) {
    if (!usedWriteTools && tpl.defaultEnableWrite) {
      continue;
    }
    const textForMatch =
      tpl.slug === 'issue-investigator'
        ? intentText.replace(DESCRIPTIVE_TROUBLESHOOT_EXCLUDE_RE, ' ')
        : intentText;
    if (tpl.pattern.test(textForMatch)) {
      return tpl;
    }
  }
  return undefined;
}

export class SubagentService {
  private readonly storage: SubagentStoragePort;
  readonly profileStore: AgentProfileStore;
  private readonly clock: ClockPort;
  private runner: SubagentSessionRunner | null;
  private teamService: SubagentTeamBridge | null;
  private readonly collaboration?: CollaborationLibrary;
  private onEvent?: (event: SubagentEvent) => void;
  private getKnownApprovalRequest?: (approvalId: string) => ApprovalRequest | undefined;
  private readonly skillRegistry: SkillRegistry | null;
  private readonly hookEngine: HookEngine | null;
  private readonly sessionPolicies = new Map<string, SubagentSessionPolicy>();

  constructor(options: SubagentServiceOptions) {
    this.storage = options.storage;
    this.profileStore = options.profileStore;
    this.clock = options.clock ?? systemClock;
    this.runner = options.runner ?? null;
    this.teamService = options.teamService ?? null;
    this.collaboration = options.collaboration;
    this.onEvent = options.onEvent;
    this.getKnownApprovalRequest = options.getKnownApprovalRequest;
    this.skillRegistry = options.skillRegistry ?? null;
    this.hookEngine = options.hookEngine ?? null;
  }

  attachRunner(runner: SubagentSessionRunner | null): void {
    this.runner = runner;
  }

  attachTeamService(teamService: SubagentTeamBridge | null): void {
    this.teamService = teamService;
  }

  setEventListener(listener: ((event: SubagentEvent) => void) | undefined): void {
    this.onEvent = listener;
  }

  setKnownApprovalResolver(
    resolver: ((approvalId: string) => ApprovalRequest | undefined) | undefined,
  ): void {
    this.getKnownApprovalRequest = resolver;
  }

  // ---------------------------------------------------------------- Tier 2 画像管理

  listProfiles(workspaceRoot?: string | null): SubagentProfile[] {
    if (this.collaboration) return this.collaboration.profilesForWorkspace(workspaceRoot);
    return this.profileStore.listProfiles(workspaceRoot);
  }

  listProfilesForSession(sessionId: string): SubagentProfile[] {
    const session = this.storage.getSession(sessionId);
    if (!session || session.kind !== 'main' || session.deletedAt !== null) throw notFound('Session', sessionId);
    return this.collaboration?.listToolProfiles(session.projectId) ?? this.listProfiles(session.workspaceRoot);
  }

  private requireToolProfileContext(sessionId: string): { session: Session; library: CollaborationLibrary } {
    const session = this.storage.getSession(sessionId);
    if (!session || session.kind !== 'main' || session.deletedAt || session.archivedAt) {
      throw validationError('只有有效的主会话可管理专员档案。', 'subagent_main_only');
    }
    if (!this.collaboration) throw unsupported('专员档案管理（当前宿主未接入协作目录）');
    return { session, library: this.collaboration };
  }

  getToolProfile(sessionId: string, idOrSlug: string): ToolProfileSnapshot {
    const { session, library } = this.requireToolProfileContext(sessionId);
    return library.getToolProfile(idOrSlug, session.projectId);
  }

  prepareToolProfileChange(sessionId: string, input: ToolProfileChangeInput): ToolProfileChange {
    const { session, library } = this.requireToolProfileContext(sessionId);
    const { operation, draft } = input;
    const before = operation === 'create' ? null : library.getToolProfile(input.idOrSlug!, session.projectId);
    if (before && input.expectedRevision !== undefined && before.revision !== input.expectedRevision) {
      throw validationError('档案已变更，请重新 preview 获取修订号后再试。', 'subagent_revision_conflict');
    }
    const current = before?.profile;
    if (current && draft.scope !== undefined && draft.scope !== current.scope) {
      throw validationError('修改档案时须保留来源范围，如需不同范围请新建档案。', 'subagent_profile_scope_denied');
    }
    const sourceScope = current?.scope ?? draft.scope ?? (session.projectId ? 'project' : 'global');
    const workspaceRoot = library.resolveToolProfileRoot(session, sourceScope, before ?? undefined);
    const assetScope: CollaborationScope = before?.source?.scope ?? (sourceScope === 'project'
      ? { kind: 'projects', projectIds: [session.projectId!] } : { kind: 'global' });
    if (operation === 'delete') return { before, after: null, sourceScope, assetScope, workspaceRoot };

    const slug = draft.slug ?? current?.slug;
    const name = draft.name ?? current?.name;
    const description = draft.description ?? current?.description;
    const systemPrompt = draft.systemPrompt ?? current?.systemPrompt;
    if (!slug || !name || !description || !systemPrompt) {
      throw validationError('档案需要有效的标识、名称、职责与系统指令。');
    }
    const after: SaveSubagentProfileInput = {
      slug, name, description, systemPrompt: systemPrompt.replace(/\r\n/g, '\n').trim(),
      scope: sourceScope, assetScope, workspaceRoot,
      ...(current?.assetId ? { assetId: current.assetId } : {}),
      modelId: draft.modelId === undefined ? current?.modelId ?? null : draft.modelId,
      providerId: draft.providerId === undefined ? current?.providerId ?? null : draft.providerId,
      enableWrite: draft.enableWrite ?? current?.enableWrite ?? false,
      enableMcp: draft.enableMcp ?? current?.enableMcp ?? false,
      workspaceMode: draft.workspaceMode ?? current?.workspaceMode ?? 'inherit',
      autoMatch: draft.autoMatch ?? current?.autoMatch ?? false,
      relationMode: draft.relationMode ?? current?.relationMode ?? 'independent',
      tags: [...new Set(draft.tags ?? current?.tags ?? [])],
      defaultSkills: draft.defaultSkills ?? current?.defaultSkills ?? [],
    };
    const texts = [slug, name, description, after.systemPrompt, after.modelId, after.providerId,
      ...(after.tags ?? []), ...(after.defaultSkills ?? [])];
    if (texts.some((text) => text && (redactSensitiveText(text, { redactEnvAssignments: true }).redactedCount > 0 ||
        redactCredentialUrls(text) !== text))) {
      throw validationError('专员档案包含疑似明文凭证，请改用占位符。');
    }
    library.validateToolProfileDestination(after, session.projectId, before ?? undefined);
    return { before, after, sourceScope, assetScope, workspaceRoot };
  }

  commitToolProfileChange(sessionId: string, change: ToolProfileChange): ToolProfileSnapshot | null {
    const { session, library } = this.requireToolProfileContext(sessionId);
    if (session.workMode === 'plan' || session.permissionMode === 'readOnly') {
      throw validationError('当前处于计划或只读模式，无法写入专员档案。', 'subagent_profile_write_blocked');
    }
    if (change.after) {
      const profile = library.saveProfile(change.after, true);
      this.emit({ type: 'profile.changed', scope: profile.scope, slug: profile.slug });
      return library.getToolProfile(profile.assetId!, session.projectId);
    }
    const source = change.before!.source!;
    const { deleted } = library.deleteProfile({
      assetId: source.id, scope: source.sourceScope, slug: source.slug, workspaceRoot: change.workspaceRoot,
    }, true);
    if (!deleted) throw validationError('档案已变更，请重新 preview 后再试。', 'subagent_revision_conflict');
    this.emit({ type: 'profile.changed', scope: source.sourceScope, slug: source.slug });
    return null;
  }

  saveProfile(
    input: Parameters<AgentProfileStore['saveProfile']>[0],
  ): SubagentProfile {
    const profile = this.collaboration?.saveProfile(input) ?? this.profileStore.saveProfile(input);
    this.emit({ type: 'profile.changed', scope: profile.scope, slug: profile.slug });
    return profile;
  }

  deleteProfile(
    input: Parameters<AgentProfileStore['deleteProfile']>[0],
  ): { deleted: boolean } {
    const result = this.collaboration?.deleteProfile(input) ?? this.profileStore.deleteProfile(input);
    if (result.deleted) {
      this.emit({
        type: 'profile.changed',
        scope: input.scope,
        slug: assertValidSubagentSlug(input.slug),
      });
    }
    return result;
  }

  // ---------------------------------------------------------------- 运行时查询与巡检

  canUseSubagentTool(sessionId: string): boolean {
    if (!sessionId || !sessionId.trim()) return false;
    const session = this.storage.getSession(sessionId);
    return Boolean(session && session.deletedAt === null && session.kind === 'main');
  }

  describeWriteDenial(sessionId: string): string | null {
    const policy = this.resolveSubagentContext(sessionId);
    if (!policy || policy.enableWrite) return null;
    return `子代理「${policy.agentName}」当前处于只读模式（enableWrite=false），禁止写文件或执行命令。`;
  }

  listRuns(parentSessionId: string): SubagentRunRecord[] {
    return this.storage.listSubagentRuns(parentSessionId).map((run) => this.hydrateRun(run));
  }

  getUsage(parentSessionId: string): { items: SubagentUsageItem[]; total: UsageTotals } {
    return this.storage.getSubagentUsage(parentSessionId);
  }

  recoverOnStartup(): { recoveredRuns: number } {
    const running = this.storage.listRunningSubagentRuns?.() ?? [];
    let recoveredRuns = 0;
    const nowIso = this.clock.nowIso();
    for (const run of running) {
      const stillRunning = this.runner?.isRunning(run.childSessionId) ?? false;
      if (stillRunning) continue;
      const lease = this.storage.getSessionLease(run.childSessionId);
      if (lease && lease.expiresAt > nowIso) continue;
      try {
        this.storage.recoverStaleSessionRuns(run.childSessionId);
        const updated = this.storage.updateSubagentRun(run.id, {
          status: 'stopped',
          errorMessage: '上次运行未正常收尾（进程中断），已收敛为 stopped',
        });
        this.emit({
          type: 'run.updated',
          parentSessionId: run.parentSessionId,
          run: updated,
        });
        recoveredRuns += 1;
      } catch {
        // 单个异常不阻塞启动巡检
      }
    }
    return { recoveredRuns };
  }

  resolveSubagentContext(sessionId: string): SubagentSessionPolicy | null {
    const cached = this.sessionPolicies.get(sessionId);
    if (cached) return cached;

    const session = this.storage.getSession(sessionId);
    if (!session || session.kind !== 'subagent' || !session.parentSessionId) {
      return null;
    }
    const run = this.storage.getSubagentRunByChildSession(sessionId);
    let enableWrite = true;
    let enableMcp = false;
    let systemPrompt: string | null = null;
    let defaultSkills: string[] | undefined;
    if (run?.agentSlug) {
      try {
        const profile =
          this.collaboration?.findBySlug(run.agentSlug, session.projectId) ??
          this.profileStore.getProfile(run.agentSlug, session.workspaceRoot);
        if (profile) {
          enableWrite = profile.enableWrite;
          enableMcp = profile.enableMcp;
          systemPrompt = profile.systemPrompt;
          defaultSkills = profile.defaultSkills;
        } else {
          // 具名专员画像缺失时 fail-closed 降为只读，防止因画像损坏/丢失静默放开写权限
          enableWrite = false;
        }
      } catch {
        // 画像读取异常不阻塞上下文解析，但写权限必须 fail-closed
        enableWrite = false;
      }
    }
    const reconstructed: SubagentSessionPolicy = {
      childSessionId: session.id,
      parentSessionId: session.parentSessionId,
      tier: run?.tier ?? 'ephemeral',
      agentSlug: run?.agentSlug ?? null,
      agentName: run?.agentName ?? session.title,
      enableWrite,
      enableMcp,
      systemPrompt,
      ...(defaultSkills && defaultSkills.length > 0 ? { defaultSkills } : {}),
      workspaceRoot: session.workspaceRoot,
    };
    this.sessionPolicies.set(sessionId, reconstructed);
    return reconstructed;
  }

  // ---------------------------------------------------------------- 核心执行（1 / 2 / 2→3）

  async runSubagent(input: RunSubagentInput): Promise<RunSubagentResult> {
    const task = typeof input.task === 'string' ? input.task.trim() : '';
    if (!task) {
      throw validationError('子代理任务 task 不能为空');
    }

    const parent = this.storage.getSession(input.parentSessionId);
    if (!parent || parent.deletedAt !== null) {
      throw notFound('Session', input.parentSessionId);
    }
    if (parent.kind !== 'main') {
      throw validationError('只有主会话（kind=main）允许调度子代理，子会话禁止嵌套调用');
    }

    const rawSlug = input.agentSlug?.trim() || null;
    let profile: SubagentProfile | null = null;
    if (input.profileId && this.collaboration) {
      profile = this.collaboration.resolveProfile(input.profileId, parent.projectId);
    } else if (rawSlug) {
      const validSlug = assertValidSubagentSlug(rawSlug);
      profile = this.collaboration?.findBySlug(validSlug, parent.projectId)
        ?? this.profileStore.getProfile(validSlug, parent.workspaceRoot);
      if (!profile) {
        throw notFound('SubagentProfile', validSlug);
      }

    }

    const tier: SubagentTier = profile ? 'persistent' : 'ephemeral';
    const agentSlug = profile ? profile.slug : null;
    const agentName = profile
      ? profile.name
      : (input.agentName?.trim() || '临时子代理').slice(0, 64);
    const enableWrite = profile ? profile.enableWrite : (input.enableWrite ?? true);
    const enableMcp = profile ? profile.enableMcp : (input.enableMcp ?? false);
    const effectiveModelId = input.modelId ?? profile?.modelId ?? null;
    const effectiveProviderId = input.providerId ?? profile?.providerId ?? null;
    const systemPrompt = profile ? profile.systemPrompt : (input.systemPrompt?.trim() || null);
    const suggestPromote =
      tier === 'ephemeral' &&
      (input.suggestPromote === true ||
        (input.suggestPromote !== false && SUGGEST_PROMOTE_HINT_RE.test(task)));

    // 同一 parentSessionId 内相同 Tier 2 agentSlug 复用最近有效 childSessionId 续聊；
    // 跨主会话完全隔离：新主会话只带通用画像开洁净子会话。
    let childSession: Session | null = null;
    if (tier === 'persistent' && agentSlug !== null) {
      const priorRuns = this.storage.listSubagentRuns(parent.id);
      for (let i = priorRuns.length - 1; i >= 0; i -= 1) {
        const candidateRun = priorRuns[i]!;
        if (candidateRun.agentSlug !== agentSlug && candidateRun.promotedSlug !== agentSlug) {
          continue;
        }
        const existingChild = this.storage.getSession(candidateRun.childSessionId);
        if (
          existingChild &&
          existingChild.kind === 'subagent' &&
          existingChild.parentSessionId === parent.id &&
          existingChild.deletedAt === null &&
          existingChild.archivedAt === null &&
          (!profile?.assetId || this.storage.getAppState?.(`subagent-profile:${existingChild.id}`) === profile.assetId)
        ) {
          childSession = existingChild;
          break;
        }
      }
      if (childSession) {
        if (this.runner?.isRunning(childSession.id)) {
          throw validationError(
            `子智能体「${agentName}」当前正在执行上一轮任务，请等待完成后再续聊或先停止它`,
          );
        }
        if (effectiveModelId !== null && (childSession.modelId !== effectiveModelId ||
          (effectiveProviderId !== null && childSession.providerId !== effectiveProviderId))) {
          childSession = this.storage.setSessionModel(childSession.id, {
            providerId: effectiveProviderId,
            modelId: effectiveModelId,
          });
        }
      }
    }

    if (!childSession) {
      childSession = this.storage.createSession({
        title: agentName,
        workspaceRoot: parent.workspaceRoot,
        projectId: parent.projectId,
        kind: 'subagent',
        parentSessionId: parent.id,
        ...(effectiveProviderId ? { providerId: effectiveProviderId } : {}),
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
      });
    }
    if (profile?.assetId) this.storage.setAppState?.(`subagent-profile:${childSession.id}`, profile.assetId);

    let run = this.storage.createSubagentRun({
      parentSessionId: parent.id,
      childSessionId: childSession.id,
      tier,
      agentSlug,
      agentName,
      taskSummary: task.slice(0, 500),
      status: 'running',
      suggestPromote,
    });

    this.sessionPolicies.set(childSession.id, {
      childSessionId: childSession.id,
      parentSessionId: parent.id,
      tier,
      agentSlug,
      agentName,
      enableWrite,
      enableMcp,
      systemPrompt,
      ...(profile?.defaultSkills && profile.defaultSkills.length > 0
        ? { defaultSkills: profile.defaultSkills }
        : {}),
      workspaceRoot: parent.workspaceRoot,
    });

    this.emit({ type: 'run.created', parentSessionId: parent.id, run });

    const runner = this.runner;
    if (!runner) {
      run = this.storage.updateSubagentRun(run.id, {
        status: 'failed',
        errorMessage: '宿主尚未接入子代理会话运行器',
      });
      this.emit({ type: 'run.updated', parentSessionId: parent.id, run });
      throw unsupported('子代理运行（宿主尚未接入会话运行器）', 'subagent_runner_missing');
    }

    let stoppedByCaller = false;
    const onAbort = (): void => {
      stoppedByCaller = true;
      try {
        this.stopRun(run.id);
      } catch {
        // ignore stop failure during abort
      }
    };
    if (input.signal) {
      if (input.signal.aborted) {
        onAbort();
        const latest = this.storage.getSubagentRun(run.id) ?? run;
        return {
          ok: false,
          runId: latest.id,
          childSessionId: childSession.id,
          tier,
          agentSlug,
          agentName,
          status: 'stopped',
          output: '子代理运行已中止',
          suggestPromote: false,
          usage: this.findUsageItem(parent.id, childSession.id),
        };
      }
      input.signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      let effectiveTask = task;
      if (this.hookEngine) {
        const startHook = await this.hookEngine.trigger({
          event: 'SubagentStart',
          target: agentSlug ?? agentName,
          workspaceRoot: parent.workspaceRoot,
          sessionId: childSession.id,
          payload: {
            runId: run.id,
            parentSessionId: parent.id,
            childSessionId: childSession.id,
            tier,
            agentSlug,
            agentName,
            task,
          },
          signal: input.signal,
        });
        if (startHook.blocked) {
          const reason = startHook.reason ?? '子智能体启动被生命周期钩子拦截';
          const failedRun = this.storage.updateSubagentRun(run.id, {
            status: 'failed',
            errorMessage: reason,
          });
          this.emit({ type: 'run.updated', parentSessionId: parent.id, run: failedRun });
          return {
            ok: false,
            runId: failedRun.id,
            childSessionId: childSession.id,
            tier: failedRun.tier,
            agentSlug: failedRun.agentSlug,
            agentName: failedRun.agentName,
            status: 'failed',
            output: reason,
            suggestPromote: false,
            usage: this.findUsageItem(parent.id, childSession.id),
          };
        }
        if (startHook.additionalContext) {
          effectiveTask = `${task}\n\n[钩子附加上下文]\n${startHook.additionalContext}`;
        }
      }

      const pendingKey = `subagent-next-model:${childSession.id}`;
      const next = this.storage.getAppState?.(pendingKey) as CollaborationModelChoice | null | undefined;
      const model = input.model ?? next ?? undefined;
      const turnOutcome = await runner.runTurn({
        sessionId: childSession.id,
        text: effectiveTask,
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        ...(effectiveProviderId ? { providerId: effectiveProviderId } : {}),
        ...(model ? { model } : {}),
        ...(input.coordinatorModel ? { coordinatorModel: input.coordinatorModel } : {}),
      });
      if (next && !input.model && JSON.stringify(this.storage.getAppState?.(pendingKey)) === JSON.stringify(next)) {
        this.storage.setAppState?.(pendingKey, null);
      }

      const currentRun = this.storage.getSubagentRun(run.id) ?? run;
      if (stoppedByCaller || currentRun.status === 'stopped') {
        const finalRun =
          currentRun.status === 'stopped'
            ? currentRun
            : this.storage.updateSubagentRun(run.id, {
                status: 'stopped',
                errorMessage: '子代理运行已停止',
              });
        this.emit({ type: 'run.updated', parentSessionId: parent.id, run: finalRun });
        if (this.hookEngine) {
          await this.hookEngine
            .trigger({
              event: 'SubagentStop',
              signal: input.signal,
              target: agentSlug ?? agentName,
              workspaceRoot: parent.workspaceRoot,
              sessionId: childSession.id,
              payload: { runId: finalRun.id, status: 'stopped', agentSlug, agentName },
            })
            .catch(() => undefined);
        }
        const usage = this.emitAndReturnUsage(parent.id, childSession.id);
        return {
          ok: false,
          runId: finalRun.id,
          childSessionId: childSession.id,
          tier,
          agentSlug,
          agentName,
          status: 'stopped',
          output: this.extractChildOutput(childSession.id, turnOutcome) || '子代理运行已停止',
          suggestPromote: false,
          usage,
        };
      }

      const output = this.extractChildOutput(childSession.id, turnOutcome);
      const doneRun = this.storage.updateSubagentRun(run.id, { status: 'done' });
      this.emit({ type: 'run.updated', parentSessionId: parent.id, run: doneRun });
      if (this.hookEngine) {
        await this.hookEngine
          .trigger({
            event: 'SubagentStop',
            signal: input.signal,
            target: agentSlug ?? agentName,
            workspaceRoot: parent.workspaceRoot,
            sessionId: childSession.id,
            payload: { runId: doneRun.id, status: 'done', agentSlug, agentName },
          })
          .catch(() => undefined);
      }
      const usage = this.emitAndReturnUsage(parent.id, childSession.id);
      return {
        ok: true,
        runId: doneRun.id,
        childSessionId: childSession.id,
        tier: doneRun.tier,
        agentSlug: doneRun.agentSlug,
        agentName: doneRun.agentName,
        status: doneRun.status,
        output,
        suggestPromote: doneRun.suggestPromote,
        usage,
      };
    } catch (err) {
      const isAborted =
        stoppedByCaller ||
        (isCoreError(err) && err.code === 'ABORTED') ||
        (err instanceof Error &&
          (err.name === 'AbortError' || /\b(aborted|cancelled|canceled)\b/i.test(err.message)));
      const message = err instanceof Error ? err.message : String(err);
      const currentRun = this.storage.getSubagentRun(run.id) ?? run;
      const nextStatus: SubagentRunStatus =
        isAborted || currentRun.status === 'stopped' ? 'stopped' : 'failed';
      const updated = this.storage.updateSubagentRun(run.id, {
        status: nextStatus,
        errorMessage: message,
      });
      this.emit({ type: 'run.updated', parentSessionId: parent.id, run: updated });
      if (this.hookEngine) {
        await this.hookEngine
          .trigger({
            event: 'SubagentStop',
            signal: input.signal,
            target: agentSlug ?? agentName,
            workspaceRoot: parent.workspaceRoot,
            sessionId: childSession.id,
            payload: { runId: updated.id, status: updated.status, agentSlug, agentName, errorMessage: message },
          })
          .catch(() => undefined);
      }
      const usage = this.emitAndReturnUsage(parent.id, childSession.id);
      return {
        ok: false,
        runId: updated.id,
        childSessionId: childSession.id,
        tier: updated.tier,
        agentSlug: updated.agentSlug,
        agentName: updated.agentName,
        status: updated.status,
        output: message,
        suggestPromote: false,
        usage,
      };
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
    }
  }

  setRunModel(runId: string, model: CollaborationModelChoice | null): void {
    const run = this.storage.getSubagentRun(runId);
    if (!run) throw notFound('SubagentRun', runId);
    if (run.tier !== 'persistent') {
      throw validationError('临时子代理每次派活都会新建子会话，不能预置下轮模型');
    }
    const selected: CollaborationModelChoice | null =
      model === null
        ? null
        : 'preference' in model
          ? { preference: model.preference }
          : this.runner?.resolveModel?.(run.childSessionId, model) ?? model;
    this.storage.setAppState?.(`subagent-next-model:${run.childSessionId}`, selected);
    this.emit({ type: 'run.updated', parentSessionId: run.parentSessionId, run });
  }

  stopRun(runId: string): { stopped: boolean } {
    const run = this.storage.getSubagentRun(runId);
    if (!run) {
      throw notFound('SubagentRun', runId);
    }
    this.runner?.cancel(run.childSessionId);
    if (run.status !== 'running') {
      return { stopped: false };
    }
    const updated = this.storage.updateSubagentRun(run.id, {
      status: 'stopped',
      errorMessage: '用户停止运行',
    });
    this.emit({ type: 'run.updated', parentSessionId: run.parentSessionId, run: updated });
    return { stopped: true };
  }

  listPendingApprovals(parentSessionId: string): SubagentPendingApproval[] {
    const runs = this.storage.listSubagentRuns(parentSessionId);
    if (runs.length === 0) return [];

    // 按 childSessionId 去重，避免同一专员多次续聊重复上报同一条待决审批。
    const latestRunByChild = new Map<string, SubagentRunRecord>();
    for (const run of runs) {
      latestRunByChild.set(run.childSessionId, run);
    }

    const approvals: SubagentPendingApproval[] = [];
    for (const [childSessionId, run] of latestRunByChild.entries()) {
      const childSession = this.storage.getSession(childSessionId);
      if (!childSession || childSession.deletedAt !== null) continue;
      for (const audit of this.storage.listPendingApprovalAudits(childSessionId)) {
        const known = this.getKnownApprovalRequest?.(audit.approvalId);
        approvals.push({
          runId: run.id,
          parentSessionId: run.parentSessionId,
          agentName: run.agentName,
          sessionId: childSessionId,
          approvalId: audit.approvalId,
          toolName: audit.toolName,
          actionType: audit.actionType,
          summary: audit.summary,
          consequence: known?.consequence ?? '',
          isProtectedPath: known?.isProtectedPath ?? false,
          isCrossWorkspace: known?.isCrossWorkspace ?? false,
          sendsToModel: known?.sendsToModel ?? false,
          requestedAt: audit.requestedAt,
          expiresAt: known?.expiresAt ?? audit.requestedAt,
          state: 'pending',
          decision: null,
        });
      }
    }

    approvals.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
    return approvals;
  }

  // ---------------------------------------------------------------- 1→2 升格抽象提炼与编入团队

  buildPromoteDraft(runId: string): SubagentPromoteDraft {
    const run = this.storage.getSubagentRun(runId);
    if (!run) {
      throw notFound('SubagentRun', runId);
    }
    const parent = this.storage.getSession(run.parentSessionId);
    const messages = this.storage.listMessages(run.childSessionId);

    const usedTools = new Set<string>();
    let usedWriteTools = false;
    let assistantOutput = '';
    for (const msg of messages) {
      if (msg.role === 'tool' && msg.toolName) {
        usedTools.add(msg.toolName);
        if (WRITE_TOOL_NAMES.has(msg.toolName)) {
          usedWriteTools = true;
        }
      } else if (msg.role === 'assistant' && msg.content.trim()) {
        assistantOutput = msg.content.trim();
      }
    }

    // 仅扫描任务描述与非泛化角色意图，绝不扫描助手回复正文，避免汇报内容触发误判。
    const intentText = [
      run.taskSummary,
      run.agentName !== '临时子代理' ? run.agentName : '',
    ]
      .filter((s) => s.trim().length > 0)
      .join(' ');
    const matched = matchSpecialistTemplate(intentText, usedWriteTools);
    const baseName = matched
      ? matched.name
      : run.agentName !== '临时子代理' && run.agentName.trim().length > 0
        ? run.agentName.trim()
        : '任务执行专员';
    const baseSlug = matched ? matched.slug : 'task-specialist';

    const existingSlugs = new Set(
      this.profileStore.listProfiles(parent?.workspaceRoot ?? null).map((p) => p.slug),
    );
    let slug = baseSlug;
    let suffix = 2;
    while (existingSlugs.has(slug)) {
      slug = `${baseSlug}-${suffix}`;
      suffix += 1;
    }

    const generalizedFocus = stripSpecificDetails(run.taskSummary);
    const description = matched
      ? matched.description
      : generalizedFocus
        ? `负责通用化的「${generalizedFocus.slice(0, 36)}」类专项任务并输出结构化结果。`
        : '负责同类专项任务分析、执行与结果汇总。';

    const toolSummary =
      usedTools.size > 0
        ? `常用工具轨迹：${[...usedTools].slice(0, 8).join('、')}。`
        : '按任务需要合理选择工作区只读或写入工具。';
    const hasStructuredOutput = /^#{1,3}\s|\n[-*]\s/m.test(assistantOutput);
    const outputStructureNote = hasStructuredOutput
      ? '输出格式：沿用分节标题与条列清单结构，给出结论、核实依据与可执行后续项。'
      : '输出格式：先给核心结论，再列出核查依据与风险提示。';

    const enableWrite = usedTools.size > 0 ? usedWriteTools : (matched?.defaultEnableWrite ?? true);
    const enableMcp = false;

    const systemPromptParts = [
      matched
        ? matched.systemPrompt
        : `你是项目中的「${baseName}」。\n职责：承担跨任务的同类专项工作，抽象复用经验而非绑定单次具体文件路径。`,
      toolSummary,
      outputStructureNote,
    ];

    return {
      runId: run.id,
      slug,
      name: baseName,
      description,
      systemPrompt: systemPromptParts.join('\n'),
      scope: 'project' satisfies SubagentScope,
      enableWrite,
      enableMcp,
      autoMatch: true,
      relationMode: 'inherit',
    };
  }

  promoteRun(draft: SubagentPromoteDraft): { profile: SubagentProfile; run: SubagentRunRecord } {
    const run = this.storage.getSubagentRun(draft.runId);
    if (!run) {
      throw notFound('SubagentRun', draft.runId);
    }
    const parent = this.storage.getSession(run.parentSessionId);
    if (!parent) {
      throw notFound('Session', run.parentSessionId);
    }

    const profile = this.saveProfile({
      slug: assertValidSubagentSlug(draft.slug),
      name: draft.name,
      description: draft.description,
      systemPrompt: draft.systemPrompt,
      scope: draft.scope,
      workspaceRoot: parent.workspaceRoot,
      enableWrite: draft.enableWrite,
      enableMcp: draft.enableMcp,
      autoMatch: draft.autoMatch,
      relationMode: draft.relationMode,
    });

    // 原地更新当前 subagent_runs，保留原 childSessionId 与主会话内已有对话上下文。
    const updatedRun = this.storage.updateSubagentRun(run.id, {
      tier: 'persistent',
      agentSlug: profile.slug,
      agentName: profile.name,
      promotedSlug: profile.slug,
      suggestPromote: false,
    });

    const cachedPolicy = this.sessionPolicies.get(run.childSessionId);
    if (cachedPolicy) {
      this.sessionPolicies.set(run.childSessionId, {
        ...cachedPolicy,
        tier: 'persistent',
        agentSlug: profile.slug,
        agentName: profile.name,
        enableWrite: profile.enableWrite,
        enableMcp: profile.enableMcp,
        systemPrompt: profile.systemPrompt,
      });
    }

    const hydratedRun = this.hydrateRun(updatedRun);
    this.emit({ type: 'run.updated', parentSessionId: run.parentSessionId, run: hydratedRun });
    return { profile, run: hydratedRun };
  }

  async mergeToTeam(parentSessionId: string, title?: string): Promise<Team> {
    if (!this.teamService) {
      throw unsupported('合入团队（当前未接入 TeamService）', 'subagent_team_service_missing');
    }
    const parent = this.storage.getSession(parentSessionId);
    if (!parent || parent.deletedAt !== null) {
      throw notFound('Session', parentSessionId);
    }
    if (parent.kind !== 'main') {
      throw validationError('只有主会话下的独立子代理才能合入团队');
    }

    const runs = this.storage.listSubagentRuns(parentSessionId);
    const activeByChild = new Map<string, SubagentRunRecord>();
    for (const run of runs) {
      const child = this.storage.getSession(run.childSessionId);
      if (!child || child.deletedAt !== null || child.archivedAt !== null) continue;
      if (run.status === 'failed') continue;
      activeByChild.set(run.childSessionId, run);
    }

    if (activeByChild.size === 0) {
      throw validationError('当前主会话没有可编入团队的活跃独立子代理');
    }

    let team = this.teamService.getTeamByCoordinatorSession(parent.id);
    if (!team) {
      team = this.teamService.createTeam({
        coordinatorSessionId: parent.id,
        title: title?.trim() || `${parent.title} · 协作团队`.slice(0, 80),
      });
    }

    const existingNames = new Set(
      this.teamService.getStatus(team.id).members.map((m) => m.name),
    );

    for (const run of activeByChild.values()) {
      if (run.status === 'running') {
        try {
          this.stopRun(run.id);
        } catch {
          // ignore stop error when merging
        }
      }

      const rawBase = run.agentSlug || sanitizeTeamMemberName(run.agentName, 'subagent');
      let memberName = SUBAGENT_SLUG_REGEX.test(rawBase)
        ? rawBase
        : sanitizeTeamMemberName(rawBase, 'subagent');
      if (existingNames.has(memberName)) {
        let idx = 2;
        while (existingNames.has(`${memberName}-${idx}`)) {
          idx += 1;
        }
        memberName = `${memberName}-${idx}`;
      }
      existingNames.add(memberName);

      const profile = run.agentSlug
        ? this.profileStore.getProfile(run.agentSlug, parent.workspaceRoot)
        : null;
      const policy = this.resolveSubagentContext(run.childSessionId);
      const lastOutput = this.extractChildOutput(run.childSessionId);
      const handoffBrief = [
        `由独立子代理「${run.agentName}」编入团队，接续原任务上下文：`,
        `- 原任务：${run.taskSummary}`,
        ...(lastOutput ? [`- 已有阶段产出：${lastOutput.slice(0, 1200)}`] : []),
      ].join('\n');

      await this.teamService.addMember(
        {
          teamId: team.id,
          name: memberName,
          brief: handoffBrief,
          role: 'executor',
          modelId: profile?.modelId ?? null,
          enableWrite: profile?.enableWrite ?? policy?.enableWrite ?? true,
          enableMcp: profile?.enableMcp ?? policy?.enableMcp ?? false,
          enableSubagent: false,
          workspaceMode: profile?.workspaceMode ?? 'inherit',
        },
        { autoWake: false },
      );
    }

    return team;
  }

  // ---------------------------------------------------------------- SessionService 钩子适配器

  asTurnHooks(): {
    describeSubagentContext: (sessionId: string) => string | null;
    describeMainGuidance: (session: Session) => string | null;
  } {
    return {
      describeSubagentContext: (sessionId) => {
        const policy = this.resolveSubagentContext(sessionId);
        if (!policy) return null;
        const lines = [
          `你当前是一个独立子代理（名称：${policy.agentName}${policy.agentSlug ? `，slug：${policy.agentSlug}` : ''}，层级：${policy.tier === 'persistent' ? '持久化专员 Tier 2' : '临时子代理 Tier 1'}）。`,
        ];
        if (policy.systemPrompt) {
          lines.push('', '## 专员职责与设定', policy.systemPrompt);
        }
        if (policy.defaultSkills && policy.defaultSkills.length > 0 && this.skillRegistry) {
          const loadedSkills: string[] = [];
          for (const slug of policy.defaultSkills) {
            const detail = this.skillRegistry.activateSkill(slug, policy.workspaceRoot ?? null);
            if (detail) {
              loadedSkills.push(`### 技能：${detail.entry.name}（${detail.entry.slug}）\n${detail.body}`);
            }
          }
          if (loadedSkills.length > 0) {
            lines.push('', '## 默认装配技能', ...loadedSkills);
          }
        }
        lines.push(
          '',
          '## 运行边界与汇报要求',
          policy.enableWrite
            ? '- 写权限已开启，实际写盘与命令仍受主会话权限模式与系统执行闸约束。'
            : '- 当前为只读约束：禁止修改文件或执行写入/修改类命令（仅限读取、检索与分析）。',
          '- 禁止嵌套调度子代理或组建团队（subagent 与 team 工具已禁用）。',
          '- 请聚焦委派任务，在最终回复中给出清晰、结构化、带实证的结论，供主会话直接汇总。',
        );
        return lines.join('\n');
      },
      describeMainGuidance: (session) => {
        if (session.kind !== 'main') return null;
        const profiles = this.collaboration?.scopedProfiles(session.projectId) ?? this.profileStore.listProfiles(session.workspaceRoot);
        const autoProfiles = profiles.filter((p) => p.autoMatch);
        const manualProfiles = profiles.filter((p) => !p.autoMatch);

        const lines = [
          '## 子代理（Subagent）调度纪律',
          '- 面对独立子任务、并行探索或专项排查时，优先直接调用 `subagent({ action: "run", task: "..." })` 派出 Tier 1 临时子代理执行，**不要弹窗询问或要求用户先创建专员**。',
          '- 若用户在指令中表达长期复用/固化角色的意图（如「专门负责」「后续每次」「立角色」），调用 `subagent` 时将 `suggestPromote` 设为 `true`，完成后系统会自动呈现在位 1→2 升格草稿。',
          '- 如用户使用 `@slug` 显式点名某个子智能体，调用 `subagent({ action: "run", agentSlug: "slug", task: "..." })`。',
          '- 当多个子任务互不依赖时，可在同一轮同时发起多个 `subagent(action="run")` 工具调用，系统会受控并发执行并在本轮直接汇总结果。',
        ];

        if (profiles.length > 0) {
          lines.push('', '### 可用持久化子智能体目录（Tier 2）');
          for (const p of autoProfiles) {
            lines.push(
              `- \`${p.slug}\`（${p.name}${p.assetId ? `，profileId=${p.assetId}` : ''}）：${p.description} [可按任务匹配自动委派]`,
            );
          }
          for (const p of manualProfiles) {
            lines.push(
              `- \`${p.slug}\`（${p.name}${p.assetId ? `，profileId=${p.assetId}` : ''}）：${p.description} [仅限用户显式调用或 @${p.slug} 时使用]`,
            );
          }
        }
        return lines.join('\n');
      },
    };
  }

  // ---------------------------------------------------------------- 内部工具

  private extractChildOutput(
    childSessionId: string,
    turnOutcome?: { output: string } | void,
  ): string {
    if (turnOutcome && typeof turnOutcome.output === 'string' && turnOutcome.output.trim()) {
      return turnOutcome.output.trim();
    }
    const messages = this.storage.listMessages(childSessionId);
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i]!;
      if (m.role === 'assistant' && m.content.trim()) {
        return m.content.trim();
      }
    }
    return '';
  }

  private findUsageItem(parentSessionId: string, childSessionId: string): SubagentUsageItem | null {
    const summary = this.storage.getSubagentUsage(parentSessionId);
    return summary.items.find((item) => item.childSessionId === childSessionId) ?? null;
  }

  private emitAndReturnUsage(
    parentSessionId: string,
    childSessionId: string,
  ): SubagentUsageItem | null {
    try {
      const item = this.findUsageItem(parentSessionId, childSessionId);
      if (item) {
        this.emit({ type: 'run.usage', parentSessionId, usage: item });
      }
      return item;
    } catch {
      return null;
    }
  }

  private readPendingModel(childSessionId: string): CollaborationModelChoice | null {
    const raw = this.storage.getAppState?.(`subagent-next-model:${childSessionId}`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.providerId === 'string' && typeof obj.modelId === 'string') {
      const providerId = obj.providerId.trim();
      const modelId = obj.modelId.trim();
      return providerId && modelId ? { providerId, modelId } : null;
    }
    if (obj.preference === 'fast-affordable') {
      return { preference: 'fast-affordable' };
    }
    return null;
  }

  private hydrateRun(run: SubagentRunRecord): SubagentRunRecord {
    return {
      ...run,
      pendingModel: run.tier === 'persistent' ? this.readPendingModel(run.childSessionId) : null,
    };
  }

  private emit(event: SubagentEvent): void {
    if (!this.onEvent) return;
    const payload =
      event.type === 'run.created' || event.type === 'run.updated'
        ? { ...event, run: this.hydrateRun(event.run) }
        : event;
    try {
      this.onEvent(payload);
    } catch {
      // 旁路事件失败不影响核心状态
    }
  }
}
