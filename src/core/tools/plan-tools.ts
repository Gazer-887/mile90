import fs from 'node:fs';
import path from 'node:path';
import type { JsonValue, PermissionGrantRequest } from '../../shared/contracts.js';
import { approvalDenied, isCoreError, validationError } from '../errors.js';
import type { StoragePort } from '../ports.js';
import { redactSensitiveText } from '../security/redactor.js';
import type { ToolExecutionContext, ToolRuntimeOptions } from './file-tools.js';
import { AUTOMATIC_TEAM_DISPATCH_GUIDANCE } from './team-tools.js';
import { approveTurnPlan, getTurnPlan } from '../session/turn-plan-policy.js';
import { DEFAULT_GOAL_MAX_ROUNDS } from '../session/goal-controller.js';

const GENERIC_GOAL_PLACEHOLDER = '按计划持续推进当前任务直至全部完成';
const DEFAULT_SUMMARY_PLACEHOLDER = '（模型未提供计划摘要）';

/**
 * 最小测试桩的 storage 可能未实现 Goal 读写方法，按可选能力读取避免静默崩溃。
 */
type OptionalGoalStorage = Partial<Pick<StoragePort, 'getSessionGoal' | 'setSessionGoal'>>;

function resolvePlanGoalObjective(input: {
  existingObjective: string | null;
  sessionTitle: string;
  summary: string;
  planFilePath: string | null;
}): string {
  const existing = input.existingObjective?.trim() ?? '';
  const title = input.sessionTitle.trim();
  const hasConcreteSummary =
    input.summary.trim().length > 0 && input.summary.trim() !== DEFAULT_SUMMARY_PLACEHOLDER;
  const planTail = input.planFilePath ? `（计划文件：${input.planFilePath}）` : '';
  const planBased = `按已批准计划持续推进直至全部完成：${input.summary}${planTail}`;

  // 若原目标只是泛化占位词或直接沿用了会话标题（如新建页预挂 Goal 时），替换为带计划要点与落盘路径的清晰目标。
  const isPlaceholderOrTitle =
    !existing || existing === GENERIC_GOAL_PLACEHOLDER || (title.length > 0 && existing === title);
  if (isPlaceholderOrTitle) {
    return planBased.slice(0, 500);
  }

  let merged = existing;
  if (hasConcreteSummary && !merged.includes(input.summary)) {
    merged = `${merged}｜计划要点：${input.summary}`;
  }
  if (input.planFilePath && !merged.includes(input.planFilePath)) {
    merged = `${merged}${planTail}`;
  }
  return merged.slice(0, 500);
}

/**
 * 计划模式工具：`exit_plan_mode`。
 *
 * 为什么需要它：计划模式下模型只出方案不动手（提示词见 session-service 的
 * `PLAN_MODE_SYSTEM_TEXT`）。用户确认计划后，模型调这个工具申请退出计划模式。
 * 退出是一次**会改变后续行为**的动作，所以走人工审批，不自动放行。
 *
 * 批准后把会话的 workMode 写回 `chat`，本轮之后即可正常改文件与执行命令。
 */
export async function runExitPlanModeTool(
  runtime: ToolRuntimeOptions,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<JsonValue> {
  const args =
    typeof rawArgs === 'object' && rawArgs !== null
      ? (rawArgs as Record<string, unknown>)
      : {};
  const summary =
    typeof args.summary === 'string' && args.summary.trim()
      ? args.summary.trim().slice(0, 500)
      : '（模型未提供计划摘要）';
  // 完整计划（可选）：给了就落盘，会话压缩后模型还能读回来。
  const planText =
    typeof args.plan === 'string' && args.plan.trim() ? args.plan.trim() : '';

  const { storage } = runtime.service;
  const session = storage.getSession(context.sessionId);
  if (!session) {
    throw approvalDenied('会话不存在，无法退出计划模式');
  }
  const turnPlan = getTurnPlan(storage, session.id, context.turnId);
  const planningOnlyThisTurn = session.workMode !== 'plan' && turnPlan?.approved === false;
  if (session.workMode !== 'plan' && !planningOnlyThisTurn) {
    // 不在计划模式时调用是模型误判：如实说明，不假装切换成功。
    return {
      ok: false,
      reason: 'not_in_plan_mode',
      message: `当前会话不在计划模式（workMode=${session.workMode}），无需退出。`,
    };
  }

  const team = runtime.service.getPendingPlanTeam?.(context.sessionId);
  const teamTitle = team && redactSensitiveText(team.draft.selection.title.replace(/\s+/g, ' '), { redactEnvAssignments: true }).text;
  const teamNotice = teamTitle ? `\n批准执行后将自动启动团队：${teamTitle}\n` : '';

  let approvalReason: string | null;
  try {
    const outcome = await runtime.service.requestAndAuditApproval({
      sessionId: context.sessionId,
      turnId: context.turnId,
      callId: context.callId,
      action: {
        toolName: 'exit_plan_mode',
        actionType: 'exec',
        normalizedPath: null,
        cwd: session.workspaceRoot,
        command: null,
        args: [],
        beforeContentHash: null,
        afterContentHash: null,
        envPolicy: null,
      },
      summary: '退出计划模式并开始执行',
      consequence: `批准后将解除只读计划锁并开始执行（可选择普通执行或按目标持续推进）。${teamNotice}计划要点：${summary}${planText ? `\n\n---PLAN_MARKDOWN---\n${planText}` : ''}`,
      requireUserApproval: true,
      isProtectedPath: false,
      isCrossWorkspace: false,
      sendsToModel: false,
      signal: context.signal,
    });
    approvalReason = outcome.decision.reason ?? null;
  } catch (err) {
    // UX-21：用户拒绝或提出修改意见时，不将审批拒绝视为系统异常中断轮次；
    // 会话保持在计划模式并将反馈作为工具结果回传模型以便继续修订计划。
    if (isCoreError(err) && err.code === 'APPROVAL_DENIED') {
      return {
        ok: false,
        approved: false,
        workMode: 'plan',
        message: `用户未批准立即执行计划，会话保持在计划模式（${err.message}）。请按用户意见调整计划或等待指令。`,
      };
    }
    throw err;
  }

  context.signal?.throwIfAborted();
  if (!planningOnlyThisTurn && !runtime.service.setWorkMode && !runtime.service.applyApprovedPlanMode) {
    throw approvalDenied('当前宿主未提供工作模式切换能力，无法退出计划模式');
  }

  // 批准后先落计划文件：即使随后切换模式失败，计划也不会丢。
  let planFile: { path: string; bytes: number } | null = null;
  let planFileError: string | null = null;
  if (planText) {
    try {
      planFile = await persistApprovedPlan({
        workspaceRoot: session.workspaceRoot,
        sessionId: context.sessionId,
        plan: planText,
      });
    } catch (err) {
      // 落盘失败不阻断退出，但必须如实告诉模型与用户。
      planFileError = err instanceof Error ? err.message : String(err);
    }
  }

  context.signal?.throwIfAborted();
  // Plan 与 Goal 正交协同：
  // - 若用户在审阅卡点击「批准并按目标持续推进」（reason === 'approve_with_goal'），
  //   或此前已在计划阶段预开启了目标持续推进，则解除计划锁后直接进入持续推进目标态并自动落盘 Goal。
  const goalStorage = runtime.service.storage as OptionalGoalStorage;
  const existingGoal =
    typeof goalStorage.getSessionGoal === 'function'
      ? goalStorage.getSessionGoal(context.sessionId)
      : null;
  const activateGoal =
    turnPlan?.goalAfterPlan === true ||
    approvalReason === 'approve_with_goal' ||
    (existingGoal !== null && existingGoal.status === 'active' && existingGoal.continuation === true);

  if (activateGoal) {
    const resolvedObjective = resolvePlanGoalObjective({
      existingObjective: existingGoal?.objective ?? null,
      sessionTitle: session.title,
      summary,
      planFilePath: planFile?.path ?? null,
    });
    const goalPatch = {
      objective: resolvedObjective,
      status: 'active' as const,
      continuation: true,
      ...(existingGoal?.maxRounds !== undefined ? { maxRounds: existingGoal.maxRounds } : {}),
    };
    if (runtime.service.setSessionGoal) {
      runtime.service.setSessionGoal({
        sessionId: context.sessionId,
        ...goalPatch,
      });
    } else if (typeof goalStorage.setSessionGoal === 'function') {
      // 最小单测桩未注入 service.setSessionGoal 时，降级直写 storage 兜底，避免静默失效。
      goalStorage.setSessionGoal(context.sessionId, { ...goalPatch, maxRounds: existingGoal?.maxRounds ?? DEFAULT_GOAL_MAX_ROUNDS });
    }
  }

  const nextMode = activateGoal ? 'goal' : 'chat';
  const planTeamApproval = team ? { requestId: team.draft.requestId, revision: team.revision } : null;
  const handedOff = !planningOnlyThisTurn && (runtime.service.orchestration?.handoff({
    sessionId: context.sessionId, turnId: context.turnId, phase: 'execute', mode: nextMode, planTeamApproval,
    handoff: {
      summary, reason: '用户已批准计划',
      ...(planText ? { plan: planText.slice(0, 16_000) } : {}),
      ...(planFile ? { planFile: planFile.path } : {}),
    },
  }) ?? false);
  let teamReady = false;
  if (!handedOff && !planningOnlyThisTurn) {
    const modeInput = { sessionId: context.sessionId, mode: nextMode } as const;
    if (runtime.service.applyApprovedPlanMode) {
      teamReady = await runtime.service.applyApprovedPlanMode(modeInput, {
        turnId: context.turnId, planTeam: planTeamApproval, signal: context.signal,
      });
    } else {
      runtime.service.setWorkMode?.(modeInput);
    }
  }
  approveTurnPlan(storage, session.id, context.turnId);
  const message = handedOff ? '用户已批准计划，当前规划轮次结束后交给执行模型。' : activateGoal
    ? '计划已批准并转入目标持续推进模式。请立即建立清晰待办清单（todo_write）并持续推进直至全部完成。'
    : '已退出计划模式，可以开始执行。';

  const teamMessage = team?.draft.selection.mode === 'auto'
    ? `预选团队已就绪。${AUTOMATIC_TEAM_DISPATCH_GUIDANCE}`
    : '预选团队已就绪，请调用 team 查看成员并分配任务。';
  return {
    ok: true,
    workMode: nextMode,
    goalActivated: activateGoal,
    ...(handedOff ? { handoff: 'execute', summary } : {}),
    message: teamReady ? `${message} ${teamMessage}` : message,
    ...(planFile
      ? {
          planFile: planFile.path,
          planFileNote: `计划已保存到 ${planFile.path}；后续轮次如与当前工作相关，可重新读取该文件。`,
        }
      : {}),
    ...(planFileError ? { planFileError: `计划未能保存到磁盘：${planFileError}` } : {}),
  };
}

export function runHandoffToPlannerTool(runtime: ToolRuntimeOptions, rawArgs: unknown, context: ToolExecutionContext): JsonValue {
  const args = rawArgs as { summary?: unknown; reason?: unknown; blockedDetails?: unknown } | null;
  const summary = typeof args?.summary === 'string' ? args.summary.trim() : '';
  const reason = typeof args?.reason === 'string' ? args.reason.trim() : '';
  if (!summary || !reason) throw validationError('交回规划时需要填写工作摘要与原因');
  const blockedDetails = typeof args?.blockedDetails === 'string' ? args.blockedDetails.trim().slice(0, 2000) : '';
  const requested = runtime.service.orchestration?.handoff({
    sessionId: context.sessionId, turnId: context.turnId, phase: 'plan', mode: 'plan',
    handoff: { summary: summary.slice(0, 3000), reason: reason.slice(0, 500), ...(blockedDetails ? { blockedDetails } : {}) },
  });
  if (!requested) throw validationError('执行阶段结束后才能交回规划');
  return { ok: true, message: '本轮结束后交回规划模型复核。' };
}

export async function runRequestPermissionGrantTool(
  runtime: ToolRuntimeOptions, rawArgs: unknown, context: ToolExecutionContext,
): Promise<JsonValue> {
  const args = rawArgs as Record<string, unknown> | null;
  const reason = typeof args?.reason === 'string' ? args.reason.trim() : '';
  if (!reason || reason.length > 500 || !args) throw validationError('请提供 1 至 500 字的授权用途');
  const { scope, duration, access, prefix, mode } = args;
  const directory = typeof args.directory === 'string' ? args.directory.trim() : '';
  let grant: PermissionGrantRequest;
  if (scope === 'project_grant' || scope === 'directory_access') {
    if (!directory || (access !== 'ro' && access !== 'rw' && access !== 'exec')) {
      throw validationError('目录授权需要目标目录及访问权限');
    }
    if (scope === 'project_grant' && duration === 'project') grant = { scope, duration, directory, access };
    else if (scope === 'directory_access' && (duration === 'turn' || duration === 'session')) grant = { scope, duration, directory, access };
    else throw validationError('目录授权的时限与范围不匹配');
  } else if (duration === 'turn' || duration === 'session') {
    if (scope === 'session_permission_mode' && (mode === 'ask' || mode === 'autoEdit' || mode === 'full')) {
      grant = { scope, duration, mode };
    } else if (scope === 'command_prefix' && (prefix === 'git *' || prefix === 'npm test')) {
      grant = { scope, duration, directory: directory || '.', prefix: prefix === 'git *' ? 'git' : prefix };
    } else {
      throw validationError('请选择支持的权限模式或低风险命令前缀');
    }
  } else {
    throw validationError('仅项目授权使用项目时限');
  }
  try {
    const approved = await runtime.gate.requestPermissionGrant({
      sessionId: context.sessionId, turnId: context.turnId, callId: context.callId,
      grant, reason: redactSensitiveText(reason, { redactEnvAssignments: true }).text, signal: context.signal,
    });
    return { ok: true, granted: true, ...approved };
  } catch (error) {
    if (isCoreError(error) && error.code === 'APPROVAL_DENIED') {
      return { ok: false, granted: false, reason: error.message };
    }
    throw error;
  }
}

/**
 * 计划文件落盘：批准后把计划写到 `<workspace>/.jiushililu/plans/plan-<session>.md`。
 *
 * 为什么落文件而不是只存内存：会话被压缩或换轮之后，模型需要能重新读到
 * 「当初批准的计划是什么」；只放在对话历史里，压缩后就找不回来了。
 * 采用项目内独立的 plans 目录，避免与其它工具的状态目录混淆。
 */
export function planFilePathFor(workspaceRoot: string, sessionId: string): string {
  const safeId = sessionId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'session';
  return path.join(workspaceRoot, '.jiushililu', 'plans', `plan-${safeId}.md`);
}

export async function persistApprovedPlan(input: {
  workspaceRoot: string;
  sessionId: string;
  plan: string;
}): Promise<{ path: string; bytes: number }> {
  const target = planFilePathFor(input.workspaceRoot, input.sessionId);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  // 原子写：先写临时文件再改名，避免半份计划被后续轮次读到。
  const tmp = `${target}.${process.pid}.tmp`;
  const body = input.plan.trim();
  await fs.promises.writeFile(tmp, `${body}\n`, 'utf8');
  await fs.promises.rename(tmp, target);
  return { path: target, bytes: Buffer.byteLength(body, 'utf8') };
}
