import type {
  JsonValue,
  CollaborationModelChoice,
  SubagentProfile,
  SubagentPromoteDraft,
  SubagentRelationMode,
  SubagentRunRecord,
  SubagentScope,
  Team,
} from '../../shared/contracts.js';
import { SUBAGENT_RELATION_MODES, SUBAGENT_SCOPES } from '../../shared/contracts.js';
import { CoreError, validationError } from '../errors.js';
import type { RunSubagentInput, RunSubagentResult } from '../subagent/subagent-service.js';
import type { ToolExecutionContext } from './file-tools.js';
import { isTeamToolName, type ToolName } from './schemas.js';
import { isTeamMemberWriteTool, TEAM_MEMBER_WRITE_TOOLS } from './team-tools.js';
import {
  runSubagentProfileTool,
  summarizeSubagentProfile,
  type SubagentProfileToolPorts,
  type SubagentProfileToolRuntime,
} from './subagent-profile-tools.js';

export function readSubagentAction(raw: unknown): unknown {
  return typeof raw === 'object' && raw !== null && 'action' in raw ? raw.action : undefined;
}

export type SubagentToolAction = 'run' | 'promote' | 'list' | 'merge_to_team';

export interface SubagentToolArgs {
  action: SubagentToolAction;
  task?: string;
  agentSlug?: string;
  agentName?: string;
  enableWrite?: boolean;
  enableMcp?: boolean;
  modelId?: string;
  profileId?: string;
  providerId?: string;
  model?: CollaborationModelChoice;
  suggestPromote?: boolean;
  systemPrompt?: string;
  runId?: string;
  slug?: string;
  name?: string;
  description?: string;
  scope?: SubagentScope;
  autoMatch?: boolean;
  relationMode?: SubagentRelationMode;
  title?: string;
}

export interface SubagentToolContextInfo {
  enableWrite: boolean;
  enableMcp: boolean;
  agentName: string;
}

export interface SubagentToolPorts extends SubagentProfileToolPorts {
  canUseSubagentTool(sessionId: string): boolean;
  resolveSubagentContext(sessionId: string): SubagentToolContextInfo | null;
  runSubagent(input: RunSubagentInput): Promise<RunSubagentResult>;
  listProfiles(workspaceRoot?: string | null): SubagentProfile[];
  listProfilesForSession?(sessionId: string): SubagentProfile[];
  listRuns(parentSessionId: string): SubagentRunRecord[];
  buildPromoteDraft(runId: string): SubagentPromoteDraft;
  promoteRun(draft: SubagentPromoteDraft): { profile: SubagentProfile; run: SubagentRunRecord };
  mergeToTeam(parentSessionId: string, title?: string): Promise<Team>;
}

export function resolveSubagentOmittedTools(ctx: SubagentToolContextInfo): readonly ToolName[] {
  return ctx.enableWrite ? [] : [...TEAM_MEMBER_WRITE_TOOLS];
}

export function explainSubagentToolDenial(
  ctx: SubagentToolContextInfo,
  toolName: string,
): string | null {
  if (toolName === 'subagent' || isTeamToolName(toolName)) {
    return `子代理「${ctx.agentName}」禁止调用 ${toolName}（防嵌套递归）`;
  }
  if (!ctx.enableWrite && isTeamMemberWriteTool(toolName)) {
    return `子代理「${ctx.agentName}」当前为只读（enableWrite=false），禁止调用 ${toolName}`;
  }
  return null;
}

export function validateSubagentArgs(raw: unknown): SubagentToolArgs {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw validationError('subagent 参数必须为对象');
  }
  const obj = raw as Record<string, unknown>;
  const actionRaw = obj.action === undefined ? 'run' : obj.action;
  if (
    actionRaw !== 'run' &&
    actionRaw !== 'promote' &&
    actionRaw !== 'list' &&
    actionRaw !== 'merge_to_team'
  ) {
    throw validationError('subagent 参数 action 只能是 run / promote / list / merge_to_team / get / preview / apply');
  }

  const optionalString = (key: string): string | undefined => {
    const v = obj[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'string') {
      throw validationError(`subagent 参数 ${key} 必须为字符串`);
    }
    return v;
  };
  const optionalBool = (key: string): boolean | undefined => {
    const v = obj[key];
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean') {
      throw validationError(`subagent 参数 ${key} 必须为布尔值`);
    }
    return v;
  };

  let scope: SubagentScope | undefined;
  if (obj.scope !== undefined) {
    if (typeof obj.scope !== 'string' || !SUBAGENT_SCOPES.includes(obj.scope as SubagentScope)) {
      throw validationError('subagent 参数 scope 只能是 project 或 global');
    }
    scope = obj.scope as SubagentScope;
  }

  let relationMode: SubagentRelationMode | undefined;
  if (obj.relationMode !== undefined) {
    if (
      typeof obj.relationMode !== 'string' ||
      !SUBAGENT_RELATION_MODES.includes(obj.relationMode as SubagentRelationMode)
    ) {
      throw validationError('subagent 参数 relationMode 只能是 inherit / independent / team');
    }
    relationMode = obj.relationMode as SubagentRelationMode;
  }

  const task = optionalString('task');
  if (actionRaw === 'run' && (!task || !task.trim())) {
    throw validationError('subagent(action=run) 必须提供非空字符串参数 task');
  }

  const providerId = optionalString('providerId') ?? optionalString('provider_id');
  const modelId = optionalString('modelId') ?? optionalString('model_id');
  const preference = optionalString('preference');
  if (preference && preference !== 'fast-affordable') throw validationError('不支持的模型偏好');
  if (preference && (providerId || modelId)) throw validationError('模型偏好不能与精确模型同时指定');
  if (providerId && !modelId) throw validationError('指定供应商时必须指定模型');
  const model: CollaborationModelChoice | undefined = preference
    ? { preference: 'fast-affordable' }
    : providerId && modelId ? { providerId, modelId } : undefined;

  return {
    action: actionRaw,
    task,
    agentSlug: optionalString('agentSlug') ?? optionalString('agent_slug'),
    agentName: optionalString('agentName') ?? optionalString('agent_name'),
    enableWrite: optionalBool('enableWrite') ?? optionalBool('enable_write'),
    enableMcp: optionalBool('enableMcp') ?? optionalBool('enable_mcp'),
    modelId,
    providerId,
    profileId: optionalString('profileId') ?? optionalString('profile_id'),
    model,
    suggestPromote: optionalBool('suggestPromote') ?? optionalBool('suggest_promote'),
    systemPrompt: optionalString('systemPrompt') ?? optionalString('system_prompt'),
    runId: optionalString('runId') ?? optionalString('run_id'),
    slug: optionalString('slug'),
    name: optionalString('name'),
    description: optionalString('description'),
    scope,
    autoMatch: optionalBool('autoMatch') ?? optionalBool('auto_match'),
    relationMode,
    title: optionalString('title'),
  };
}

export async function runSubagentTool(
  ports: SubagentToolPorts | null,
  rawArgs: unknown,
  context: ToolExecutionContext,
  workspaceRoot?: string | null,
  profileRuntime: SubagentProfileToolRuntime = {},
): Promise<JsonValue> {
  if (!ports) {
    throw new CoreError('UNSUPPORTED', '当前宿主未接入子代理服务，subagent 工具不可用', {
      recoverable: true,
      detail: 'subagent_service_missing',
    });
  }
  if (!ports.canUseSubagentTool(context.sessionId)) {
    throw new CoreError(
      'UNSUPPORTED',
      '只有主会话（kind=main）允许调用 subagent 工具，子会话禁止嵌套调度（防递归）。',
      { recoverable: true, detail: 'subagent_main_only' },
    );
  }

  const action = readSubagentAction(rawArgs);
  if (action === 'get' || action === 'preview' || action === 'apply') {
    return runSubagentProfileTool(action, ports, rawArgs, context, profileRuntime);
  }
  const args = validateSubagentArgs(rawArgs);

  switch (args.action) {
    case 'run': {
      const input = {
        parentSessionId: context.sessionId,
        task: args.task!,
        agentSlug: args.agentSlug ?? null,
        agentName: args.agentName ?? null,
        enableWrite: args.enableWrite,
        enableMcp: args.enableMcp,
        modelId: args.modelId ?? null,
        suggestPromote: args.suggestPromote,
        systemPrompt: args.systemPrompt ?? null,
        signal: context.signal,
        ...(args.profileId ? { profileId: args.profileId } : {}),
        ...(args.providerId ? { providerId: args.providerId } : {}),
        ...(args.model ? { model: args.model } : {}),
      };
      const result = await ports.runSubagent(input);
      return result as unknown as JsonValue;
    }
    case 'list': {
      const profiles = ports.listProfilesForSession
        ? ports.listProfilesForSession(context.sessionId)
        : ports.listProfiles(workspaceRoot ?? null);
      const runs = ports.listRuns(context.sessionId);
      return {
        ok: true,
        profiles: profiles.map(summarizeSubagentProfile),
        runs,
      } as unknown as JsonValue;
    }
    case 'promote': {
      let targetRunId = args.runId?.trim();
      if (!targetRunId) {
        const runs = ports.listRuns(context.sessionId);
        const latestEphemeral = [...runs].reverse().find((r) => r.tier === 'ephemeral');
        if (!latestEphemeral) {
          throw validationError('promote 动作缺少 runId，且当前主会话暂无可升格的临时子代理记录');
        }
        targetRunId = latestEphemeral.id;
      }
      const draft = ports.buildPromoteDraft(targetRunId);
      const mergedDraft: SubagentPromoteDraft = {
        ...draft,
        ...(args.slug !== undefined ? { slug: args.slug } : {}),
        ...(args.name !== undefined ? { name: args.name } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.systemPrompt !== undefined ? { systemPrompt: args.systemPrompt } : {}),
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
        ...(args.enableWrite !== undefined ? { enableWrite: args.enableWrite } : {}),
        ...(args.enableMcp !== undefined ? { enableMcp: args.enableMcp } : {}),
        ...(args.autoMatch !== undefined ? { autoMatch: args.autoMatch } : {}),
        ...(args.relationMode !== undefined ? { relationMode: args.relationMode } : {}),
      };
      const promoted = ports.promoteRun(mergedDraft);
      return {
        ok: true,
        profile: promoted.profile,
        run: promoted.run,
      } as unknown as JsonValue;
    }
    case 'merge_to_team': {
      const team = await ports.mergeToTeam(context.sessionId, args.title);
      return {
        ok: true,
        team,
      } as unknown as JsonValue;
    }
  }
}
