import type {
  ClaimHandoffInput,
  ClaimHandoffResult,
  CreateHandoffInput,
  DreamRunResult,
  HandoffState,
  JsonValue,
  ListMemoryEntriesInput,
  ListUserProfilesInput,
  MemoryEntry,
  MemoryJournalEntry,
  MemoryLayer,
  MemoryScope,
  MemoryStatus,
  MemorySystemConfig,
  MemorySystemStatusSnapshot,
  PagedResult,
  ReflectRunStatus,
  RestoreMemoryInput,
  RestoreMemoryResult,
  RevokeMemoryInput,
  RevokeMemoryResult,
  RollbackUserProfileInput,
  SaveMemoryEntryInput,
  SaveUserProfileInput,
  Session,
  SessionHandoff,
  ToggleUserProfileInput,
  UpdateMemoryConfigInput,
  UserProfileCategory,
  UserProfileItem,
  UserProfileScope,
} from '../../shared/contracts.js';
import {
  HANDOFF_STATES,
  MEMORY_LAYERS,
  MEMORY_STATUSES,
  USER_PROFILE_CATEGORIES,
} from '../../shared/contracts.js';
import { CoreError, validationError } from '../errors.js';
import {
  canonicalizeMemoryLayer,
  canonicalizeProfileKey,
  normalizeTouchedFiles,
  type MemoryBoundContext,
} from '../memory/index.js';
import type { ExecutionGate } from '../security/index.js';
import type { ToolExecutionContext } from './file-tools.js';

export type MemoryToolAction =
  | 'status'
  | 'query'
  | 'save_profile'
  | 'toggle_profile'
  | 'rollback_profile'
  | 'delete_profile'
  | 'save_memory'
  | 'revoke_memory'
  | 'restore_memory'
  | 'distill_turn'
  | 'run_dream'
  | 'configure_system'
  | 'create_handoff'
  | 'claim_handoff'
  | 'dismiss_handoff';

const MEMORY_TOOL_ACTIONS: readonly MemoryToolAction[] = [
  'status',
  'query',
  'save_profile',
  'toggle_profile',
  'rollback_profile',
  'delete_profile',
  'save_memory',
  'revoke_memory',
  'restore_memory',
  'distill_turn',
  'run_dream',
  'configure_system',
  'create_handoff',
  'claim_handoff',
  'dismiss_handoff',
];

export interface MemoryToolPorts {
  getStatus(input?: { projectId?: string | null }): MemorySystemStatusSnapshot;
  getConfig(): MemorySystemConfig;
  updateConfig(patch: UpdateMemoryConfigInput): MemorySystemConfig;
  listProfiles(input?: ListUserProfilesInput): PagedResult<UserProfileItem>;
  getProfile(id: string): UserProfileItem | null;
  saveProfile(
    input: SaveUserProfileInput,
    boundContext?: MemoryBoundContext,
  ): UserProfileItem;
  toggleProfile(input: ToggleUserProfileInput): UserProfileItem;
  rollbackProfile(input: RollbackUserProfileInput): UserProfileItem;
  deleteProfile(id: string): { deleted: boolean };
  listEntries(input?: ListMemoryEntriesInput): PagedResult<MemoryEntry>;
  saveEntry(
    input: SaveMemoryEntryInput,
    boundContext?: MemoryBoundContext,
  ): MemoryEntry;
  revokeMemory(input: RevokeMemoryInput): RevokeMemoryResult;
  restoreMemory(input: RestoreMemoryInput): RestoreMemoryResult;
  listJournal(input?: { projectId?: string | null; limit?: number }): MemoryJournalEntry[];
  distillTurn(input: {
    sessionId: string;
    turnId?: string | null;
    signal?: AbortSignal;
  }): Promise<{ status: ReflectRunStatus; createdIds: string[]; reason: string }>;
  runDream(input?: {
    projectId?: string | null;
    signal?: AbortSignal;
  }): Promise<DreamRunResult>;
  listHandoffs(input?: {
    projectId?: string | null;
    state?: HandoffState | 'all';
  }): SessionHandoff[];
  createHandoff(
    input: CreateHandoffInput,
    boundContext?: MemoryBoundContext,
  ): SessionHandoff;
  claimHandoff(input: ClaimHandoffInput): ClaimHandoffResult;
  dismissHandoff(id: string): SessionHandoff;
}

export interface MemoryToolArgs {
  action: MemoryToolAction;
  target?: 'all' | 'profiles' | 'entries' | 'journal' | 'handoffs';
  id?: string;
  category?: UserProfileCategory;
  scope?: MemoryScope | UserProfileScope | 'all';
  projectId?: string | null;
  key?: string;
  label?: string;
  value?: string;
  enabled?: boolean;
  targetVersion?: number;
  reason?: string;
  layer?: MemoryLayer | 'all' | 'facts_and_experience';
  status?: MemoryStatus | 'all';
  title?: string;
  summary?: string;
  body?: string;
  triggerCondition?: string;
  tags?: string[];
  touchedFiles?: string[];
  emotion?: string;
  intensity?: number;
  quoteAnchor?: string;
  occurredOn?: string;
  sourceSnippet?: string;
  query?: string;
  keyword?: string;
  turnId?: string;
  sessionId?: string;
  page?: number;
  pageSize?: number;
  limit?: number;
  force?: boolean;
  dreamEnabled?: boolean;
  dreamIdleMinutes?: number;
  autoExtractProfileEnabled?: boolean;
  autoReflectEnabled?: boolean;
  completedSummary?: string;
  commitBaseline?: string;
  nextSteps?: string[];
  verifiedPitfalls?: string[];
  blockers?: string[];
  targetSessionId?: string;
  state?: HandoffState | 'all';
}

function readOptString(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (val !== undefined) {
      if (typeof val !== 'string') {
        throw validationError(`memory 参数 ${key} 必须为字符串`);
      }
      return val;
    }
  }
  return undefined;
}

function readOptBool(obj: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (val !== undefined) {
      if (typeof val !== 'boolean') {
        throw validationError(`memory 参数 ${key} 必须为布尔值`);
      }
      return val;
    }
  }
  return undefined;
}

function readOptInt(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (val !== undefined) {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        throw validationError(`memory 参数 ${key} 必须为整数`);
      }
      return val;
    }
  }
  return undefined;
}

function readOptStringArray(obj: Record<string, unknown>, ...keys: string[]): string[] | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (val !== undefined) {
      if (!Array.isArray(val) || !val.every((x) => typeof x === 'string')) {
        throw validationError(`memory 参数 ${key} 必须为字符串数组`);
      }
      return [...val];
    }
  }
  return undefined;
}

export function validateMemoryToolArgs(raw: unknown): MemoryToolArgs {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw validationError('memory 参数必须为对象');
  }
  const obj = raw as Record<string, unknown>;
  const actionRaw = obj.action;
  if (typeof actionRaw !== 'string' || !MEMORY_TOOL_ACTIONS.includes(actionRaw as MemoryToolAction)) {
    throw validationError(
      `memory 参数 action 无效（允许：${MEMORY_TOOL_ACTIONS.join(' / ')}）`,
    );
  }
  const action = actionRaw as MemoryToolAction;

  const targetRaw = readOptString(obj, 'target');
  if (
    targetRaw !== undefined &&
    targetRaw !== 'all' &&
    targetRaw !== 'profiles' &&
    targetRaw !== 'entries' &&
    targetRaw !== 'journal' &&
    targetRaw !== 'handoffs'
  ) {
    throw validationError('memory 参数 target 只能是 all / profiles / entries / journal / handoffs');
  }

  const categoryRaw = readOptString(obj, 'category');
  if (categoryRaw !== undefined && !USER_PROFILE_CATEGORIES.includes(categoryRaw as UserProfileCategory)) {
    throw validationError(`memory 参数 category 无效：${categoryRaw}`);
  }

  const scopeRaw = readOptString(obj, 'scope');
  if (scopeRaw !== undefined && scopeRaw !== 'global' && scopeRaw !== 'project' && scopeRaw !== 'all') {
    throw validationError('memory 参数 scope 只能是 global / project / all');
  }

  const layerRaw = readOptString(obj, 'layer');
  if (
    layerRaw !== undefined &&
    layerRaw !== 'all' &&
    layerRaw !== 'facts_and_experience' &&
    !MEMORY_LAYERS.includes(layerRaw as MemoryLayer)
  ) {
    throw validationError(`memory 参数 layer 无效：${layerRaw}`);
  }

  const statusRaw = readOptString(obj, 'status');
  if (
    statusRaw !== undefined &&
    statusRaw !== 'all' &&
    !MEMORY_STATUSES.includes(statusRaw as MemoryStatus)
  ) {
    throw validationError(`memory 参数 status 无效：${statusRaw}`);
  }

  const stateRaw = readOptString(obj, 'state');
  if (
    stateRaw !== undefined &&
    stateRaw !== 'all' &&
    !HANDOFF_STATES.includes(stateRaw as HandoffState)
  ) {
    throw validationError(`memory 参数 state 无效：${stateRaw}`);
  }

  const projectIdRaw = obj.projectId ?? obj.project_id;
  let projectId: string | null | undefined;
  if (projectIdRaw !== undefined) {
    if (projectIdRaw !== null && typeof projectIdRaw !== 'string') {
      throw validationError('memory 参数 projectId 必须为字符串或 null');
    }
    projectId = projectIdRaw;
  }

  return {
    action,
    target: targetRaw as MemoryToolArgs['target'],
    id: readOptString(obj, 'id'),
    category: categoryRaw as UserProfileCategory | undefined,
    scope: scopeRaw as MemoryToolArgs['scope'],
    projectId,
    key: readOptString(obj, 'key'),
    label: readOptString(obj, 'label'),
    value: readOptString(obj, 'value'),
    enabled: readOptBool(obj, 'enabled'),
    targetVersion: readOptInt(obj, 'targetVersion', 'target_version'),
    reason: readOptString(obj, 'reason'),
    layer: layerRaw as MemoryToolArgs['layer'],
    status: statusRaw as MemoryToolArgs['status'],
    title: readOptString(obj, 'title'),
    summary: readOptString(obj, 'summary'),
    body: readOptString(obj, 'body'),
    triggerCondition: readOptString(obj, 'triggerCondition', 'trigger_condition'),
    tags: readOptStringArray(obj, 'tags'),
    touchedFiles: readOptStringArray(obj, 'touchedFiles', 'touched_files'),
    emotion: readOptString(obj, 'emotion'),
    intensity: readOptInt(obj, 'intensity'),
    quoteAnchor: readOptString(obj, 'quoteAnchor', 'quote_anchor'),
    occurredOn: readOptString(obj, 'occurredOn', 'occurred_on'),
    sourceSnippet: readOptString(obj, 'sourceSnippet', 'source_snippet'),
    query: readOptString(obj, 'query'),
    keyword: readOptString(obj, 'keyword'),
    turnId: readOptString(obj, 'turnId', 'turn_id'),
    sessionId: readOptString(obj, 'sessionId', 'session_id'),
    page: readOptInt(obj, 'page'),
    pageSize: readOptInt(obj, 'pageSize', 'page_size'),
    limit: readOptInt(obj, 'limit'),
    force: readOptBool(obj, 'force'),
    dreamEnabled: readOptBool(obj, 'dreamEnabled', 'dream_enabled'),
    dreamIdleMinutes: readOptInt(obj, 'dreamIdleMinutes', 'dream_idle_minutes'),
    autoExtractProfileEnabled: readOptBool(
      obj,
      'autoExtractProfileEnabled',
      'auto_extract_profile_enabled',
    ),
    autoReflectEnabled: readOptBool(obj, 'autoReflectEnabled', 'auto_reflect_enabled'),
    completedSummary: readOptString(obj, 'completedSummary', 'completed_summary'),
    commitBaseline: readOptString(obj, 'commitBaseline', 'commit_baseline'),
    nextSteps: readOptStringArray(obj, 'nextSteps', 'next_steps'),
    verifiedPitfalls: readOptStringArray(obj, 'verifiedPitfalls', 'verified_pitfalls'),
    blockers: readOptStringArray(obj, 'blockers'),
    targetSessionId: readOptString(obj, 'targetSessionId', 'target_session_id'),
    state: stateRaw as MemoryToolArgs['state'],
  };
}

export async function runMemoryTool(
  ports: MemoryToolPorts | null,
  gate: ExecutionGate,
  rawArgs: unknown,
  context: ToolExecutionContext,
  session: Session | null,
): Promise<JsonValue> {
  if (!ports) {
    throw new CoreError('UNSUPPORTED', '当前宿主未接入记忆服务，memory 工具不可用', {
      recoverable: true,
      detail: 'memory_service_missing',
    });
  }
  if (!session || session.kind !== 'main') {
    throw new CoreError(
      'UNSUPPORTED',
      '只有主会话（kind=main）允许调用 memory 工具，侧边/团队成员/子代理会话禁止操作记忆系统。',
      { recoverable: true, detail: 'memory_main_only' },
    );
  }

  const args = validateMemoryToolArgs(rawArgs);
  const boundContext: MemoryBoundContext = {
    sessionId: context.sessionId,
    turnId: context.turnId,
  };
  const effectiveProjectId =
    args.projectId !== undefined ? args.projectId : (session.projectId ?? null);

  switch (args.action) {
    case 'status': {
      const status = ports.getStatus({ projectId: effectiveProjectId });
      return { ok: true, status } as unknown as JsonValue;
    }

    case 'query': {
      // 只读检索绝不递增 hitCount，也不自动注入下一轮 prompt
      const target = args.target ?? 'all';
      const out: Record<string, unknown> = { ok: true, target };
      if (target === 'all' || target === 'profiles') {
        out.profiles = ports.listProfiles({
          category: args.category,
          scope: args.scope,
          projectId: effectiveProjectId,
          query: args.query,
          page: args.page,
          pageSize: args.pageSize,
        });
      }
      if (target === 'all' || target === 'entries') {
        const queryLayer =
          args.layer && args.layer !== 'all' && args.layer !== 'facts_and_experience'
            ? canonicalizeMemoryLayer(args.layer)
            : args.layer;
        out.entries = ports.listEntries({
          layer: queryLayer,
          status: args.status,
          scope: args.scope === 'all' ? 'all' : args.scope,
          projectId: effectiveProjectId,
          query: args.query,
          sourceSessionId: args.sessionId,
          page: args.page,
          pageSize: args.pageSize,
        });
      }
      if (target === 'journal') {
        out.journal = ports.listJournal({
          projectId: effectiveProjectId,
          limit: args.limit,
        });
      }
      if (target === 'handoffs') {
        out.handoffs = ports.listHandoffs({
          projectId: effectiveProjectId,
          state: args.state,
        });
      }
      return out as JsonValue;
    }

    case 'save_profile': {
      if (!args.category || !args.label || !args.value) {
        throw validationError('save_profile 必须提供 category、label 和 value');
      }
      const existing = args.id ? ports.getProfile(args.id) : null;
      const isPersonaProtected =
        args.category === 'companion' || existing?.category === 'companion';
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'save_profile',
        targetId: args.id ?? args.key ?? args.label,
        isPersonaProtected,
        isSensitiveGovernance: false,
        summary: `保存用户画像：${args.label}（${args.category}）`,
        consequence: isPersonaProtected
          ? '将写入受保护的搭档人格设定（companion），并影响后续主会话静态前缀'
          : '将保存用户画像项并计入记忆系统',
        signal: context.signal,
      });
      const scope: UserProfileScope =
        args.scope === 'project' ? 'project' : 'global';
      const canonicalKey = canonicalizeProfileKey(args.category, args.key, args.label);
      const profile = ports.saveProfile(
        {
          id: args.id,
          category: args.category,
          scope,
          projectId: scope === 'project' ? effectiveProjectId : null,
          key: canonicalKey,
          label: args.label,
          value: args.value,
          enabled: args.enabled,
          sourceSnippet: args.sourceSnippet,
          changedBy: 'agent',
          reason: args.reason,
        },
        boundContext,
      );
      return { ok: true, profile } as unknown as JsonValue;
    }

    case 'toggle_profile': {
      if (!args.id || args.enabled === undefined) {
        throw validationError('toggle_profile 必须提供 id 和 enabled');
      }
      const existing = ports.getProfile(args.id);
      const isPersonaProtected = existing?.category === 'companion';
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'toggle_profile',
        targetId: args.id,
        isPersonaProtected,
        isSensitiveGovernance: false,
        summary: `${args.enabled ? '启用' : '停用'}用户画像：${existing?.label ?? args.id}`,
        consequence: isPersonaProtected
          ? '将变更受保护的搭档人格开关状态'
          : '将变更用户画像启用状态并在下轮请求生效',
        signal: context.signal,
      });
      const profile = ports.toggleProfile({ id: args.id, enabled: args.enabled });
      return { ok: true, profile } as unknown as JsonValue;
    }

    case 'rollback_profile': {
      if (!args.id) {
        throw validationError('rollback_profile 必须提供 id');
      }
      const existing = ports.getProfile(args.id);
      const isPersonaProtected = existing?.category === 'companion';
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'rollback_profile',
        targetId: args.id,
        isPersonaProtected,
        isSensitiveGovernance: false,
        summary: `回退用户画像版本：${existing?.label ?? args.id}`,
        consequence: isPersonaProtected
          ? '将回退受保护的搭档人格设定版本'
          : '将回退用户画像至历史版本',
        signal: context.signal,
      });
      const profile = ports.rollbackProfile({
        id: args.id,
        targetVersion: args.targetVersion,
        changedBy: 'agent',
      });
      return { ok: true, profile } as unknown as JsonValue;
    }

    case 'delete_profile': {
      if (!args.id) {
        throw validationError('delete_profile 必须提供 id');
      }
      const existing = ports.getProfile(args.id);
      const isPersonaProtected = existing?.category === 'companion';
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'delete_profile',
        targetId: args.id,
        isPersonaProtected,
        isSensitiveGovernance: true,
        summary: `删除用户画像：${existing?.label ?? args.id}`,
        consequence: isPersonaProtected
          ? '将永久删除受保护的搭档人格条目'
          : '将永久删除用户画像条目',
        signal: context.signal,
      });
      const res = ports.deleteProfile(args.id);
      return { ok: true, ...res } as unknown as JsonValue;
    }

    case 'save_memory': {
      if (!args.layer || args.layer === 'all' || args.layer === 'facts_and_experience') {
        throw validationError('save_memory 必须提供具体层级 layer（fact / playbook / negative / episode）');
      }
      const normalizedLayer = canonicalizeMemoryLayer(args.layer);
      const rawTitle = args.title?.trim() ?? '';
      const rawSummary = args.summary?.trim() ?? '';
      const rawBody = args.body?.trim() ?? '';
      if (!rawSummary && !rawTitle && !rawBody) {
        throw validationError('save_memory 至少需要提供 summary、title 或 body 之一');
      }
      const resolvedSummary = rawSummary || rawBody.slice(0, 240) || rawTitle;
      const resolvedTitle = rawTitle || resolvedSummary.slice(0, 48);
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'save_memory',
        targetId: args.id ?? resolvedTitle,
        isPersonaProtected: false,
        isSensitiveGovernance: false,
        summary: `保存记忆条目：${resolvedTitle}`,
        consequence: '将保存单条记忆条目并绑定当前会话来源',
        signal: context.signal,
      });
      const scope: MemoryScope = args.scope === 'global' ? 'global' : 'project';
      const entry = ports.saveEntry(
        {
          id: args.id,
          projectId: scope === 'project' ? effectiveProjectId : null,
          scope,
          layer: normalizedLayer,
          title: resolvedTitle,
          summary: resolvedSummary,
          body: rawBody || undefined,
          triggerCondition: args.triggerCondition,
          tags: args.tags,
          touchedFiles: normalizeTouchedFiles(args.touchedFiles),
          emotion: args.emotion,
          intensity: args.intensity,
          quoteAnchor: args.quoteAnchor,
          occurredOn: args.occurredOn,
          sourceSnippet: args.sourceSnippet,
        },
        boundContext,
      );
      return { ok: true, entry } as unknown as JsonValue;
    }

    case 'revoke_memory': {
      if (!args.id && !args.keyword && !args.turnId && !args.sessionId) {
        throw validationError('revoke_memory 必须提供 id、keyword、turnId 或 sessionId 之一');
      }
      const isBatchGovernance = Boolean(args.turnId || args.sessionId);
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'revoke_memory',
        targetId: args.id ?? args.turnId ?? args.sessionId ?? args.keyword ?? null,
        isPersonaProtected: false,
        isSensitiveGovernance: isBatchGovernance,
        summary: isBatchGovernance
          ? `按${args.sessionId ? '会话' : '轮次'}批量撤回记忆`
          : `撤回记忆条目：${args.id ?? args.keyword}`,
        consequence: '将撤回匹配条目并递归级联撤回引用它的派生记忆，下一次模型请求立即失效',
        signal: context.signal,
      });
      const result = ports.revokeMemory({
        id: args.id,
        keyword: args.keyword,
        turnId: args.turnId,
        sessionId: args.sessionId,
        reason: args.reason,
        actor: 'agent',
      });
      return { ok: true, ...result } as unknown as JsonValue;
    }

    case 'restore_memory': {
      if (!args.id) {
        throw validationError('restore_memory 必须提供 id');
      }
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'restore_memory',
        targetId: args.id,
        isPersonaProtected: false,
        isSensitiveGovernance: false,
        summary: `恢复记忆条目：${args.id}`,
        consequence: '将检查上游状态并恢复指定记忆条目或梦境归并前版本',
        signal: context.signal,
      });
      const result = ports.restoreMemory({
        id: args.id,
        force: args.force,
        actor: 'agent',
      });
      return { ok: true, ...result } as unknown as JsonValue;
    }

    case 'distill_turn': {
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'distill_turn',
        targetId: args.turnId ?? context.turnId,
        isPersonaProtected: false,
        isSensitiveGovernance: false,
        summary: '触发当前轮次经验复盘提炼',
        consequence: '将对指定轮次执行因果复盘提炼并记录有效经验',
        signal: context.signal,
      });
      const res = await ports.distillTurn({
        sessionId: args.sessionId ?? context.sessionId,
        turnId: args.turnId ?? context.turnId,
        signal: context.signal,
      });
      return { ok: true, ...res } as unknown as JsonValue;
    }

    case 'run_dream': {
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'run_dream',
        targetId: effectiveProjectId,
        isPersonaProtected: false,
        isSensitiveGovernance: true,
        summary: '执行一次记忆梦境整固归并',
        consequence: '将对同层相似记忆条目归并生成合成条目，原条目保留为 superseded',
        signal: context.signal,
      });
      const res = await ports.runDream({
        projectId: effectiveProjectId,
        signal: context.signal,
      });
      return { ok: true, result: res } as unknown as JsonValue;
    }

    case 'configure_system': {
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'configure_system',
        targetId: 'memory_config',
        isPersonaProtected: false,
        isSensitiveGovernance: true,
        summary: '修改记忆系统全局配置开关',
        consequence: '将修改梦境整固、自动提取画像或自动复盘开关',
        signal: context.signal,
      });
      const config = ports.updateConfig({
        ...(args.dreamEnabled !== undefined ? { dreamEnabled: args.dreamEnabled } : {}),
        ...(args.dreamIdleMinutes !== undefined
          ? { dreamIdleMinutes: args.dreamIdleMinutes }
          : {}),
        ...(args.autoExtractProfileEnabled !== undefined
          ? { autoExtractProfileEnabled: args.autoExtractProfileEnabled }
          : {}),
        ...(args.autoReflectEnabled !== undefined
          ? { autoReflectEnabled: args.autoReflectEnabled }
          : {}),
      });
      return { ok: true, config } as unknown as JsonValue;
    }

    case 'create_handoff': {
      if (!args.title || !args.completedSummary) {
        throw validationError('create_handoff 必须提供 title 和 completedSummary');
      }
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'create_handoff',
        targetId: args.title,
        isPersonaProtected: false,
        isSensitiveGovernance: false,
        summary: `生成跨会话交接单：${args.title}`,
        consequence: '将创建 5 要素 Offer-not-Claim 交接单供后续新会话自愿认领',
        signal: context.signal,
      });
      const handoff = ports.createHandoff(
        {
          projectId: effectiveProjectId,
          title: args.title,
          completedSummary: args.completedSummary,
          commitBaseline: args.commitBaseline ?? null,
          nextSteps: args.nextSteps,
          verifiedPitfalls: args.verifiedPitfalls,
          touchedFiles: normalizeTouchedFiles(args.touchedFiles),
          blockers: args.blockers,
        },
        boundContext,
      );
      return { ok: true, handoff } as unknown as JsonValue;
    }

    case 'claim_handoff': {
      if (!args.id) {
        throw validationError('claim_handoff 必须提供 id');
      }
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'claim_handoff',
        targetId: args.id,
        isPersonaProtected: false,
        isSensitiveGovernance: false,
        summary: `认领会话交接单：${args.id}`,
        consequence: '将原子抢占并认领该交接单到目标会话',
        signal: context.signal,
      });
      const res = ports.claimHandoff({
        id: args.id,
        targetSessionId: args.targetSessionId ?? context.sessionId,
      });
      return { ok: true, ...res } as unknown as JsonValue;
    }

    case 'dismiss_handoff': {
      if (!args.id) {
        throw validationError('dismiss_handoff 必须提供 id');
      }
      await gate.authorizeMemoryMutation({
        sessionId: context.sessionId,
        turnId: context.turnId,
        callId: context.callId,
        action: 'dismiss_handoff',
        targetId: args.id,
        isPersonaProtected: false,
        isSensitiveGovernance: false,
        summary: `忽略会话交接单：${args.id}`,
        consequence: '将该交接单标记为 dismissed',
        signal: context.signal,
      });
      const handoff = ports.dismissHandoff(args.id);
      return { ok: true, handoff } as unknown as JsonValue;
    }
  }
}
