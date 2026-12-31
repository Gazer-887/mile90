import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'vitest';
import type { ApprovalPort, ProviderPort, ProviderTurnRequest, ProviderStreamChunk } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

function approvingPort(
  clock: MutableClock,
  seen: ApprovalRequest[],
  reason: string | null = 'test',
): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      seen.push(req);
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_plan',
        reason,
        decidedAt: clock.nowIso(),
      };
    },
  };
}

function denyingPort(
  clock: MutableClock,
  seen: ApprovalRequest[],
  reason: string | null = '请先补充测试步骤',
): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      seen.push(req);
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'denied' as const,
        decidedByProcessId: 'proc_plan',
        reason,
        decidedAt: clock.nowIso(),
      };
    },
  };
}

/** 记录收到的 system 段，用来断言计划模式提示词真的注入了。 */
function recordingProvider(): { port: ProviderPort; seen: ProviderTurnRequest[] } {
  const seen: ProviderTurnRequest[] = [];
  const port: ProviderPort = {
    name: 'recording',
    async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
      seen.push(request);
      yield { type: 'text-delta', delta: 'ok' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  return { port, seen };
}

/** 内容可能是纯文本或多模态 parts；统一取文本部分再断言。 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'object' && part !== null && 'text' in part
          ? String((part as { text?: unknown }).text ?? '')
          : '',
      )
      .join('\n');
  }
  return '';
}

test('计划模式：注入 plan system 段；对话模式不注入', async () => {
  const ctx = createIsolatedTestContext('jsll-plan-prompt-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen } = recordingProvider();
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_plan',
      providerPort: port,
      approvalPort: approvingPort(clock, []),
    });
    const session = service.createSession({
      title: '计划模式',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });

    const executor = createToolExecutor({ service, clock });
    const toolNames = () => executor.getSchemas({ sessionId: session.id }).map((tool) => tool.name);
    assert.ok(toolNames().includes('read_file'));
    assert.ok(!toolNames().includes('exit_plan_mode'));

    // 对话模式：不应出现计划提示词
    await service.send({ sessionId: session.id, text: '你好', providerId: 'p', modelId: 'm' });
    const chatSystem = seen[0].messages.filter((m) => m.role === 'system').map((m) => textOf(m.content));
    assert.equal(
      chatSystem.some((t) => t.includes('计划模式')),
      false,
      '对话模式不该注入计划提示词',
    );

    // 切到计划模式：必须注入，且写明禁止改盘
    service.setWorkMode({ sessionId: session.id, mode: 'plan' });
    assert.ok(toolNames().includes('exit_plan_mode'));
    await service.send({ sessionId: session.id, text: '改这个文件', providerId: 'p', modelId: 'm' });
    const planSystem = seen[1].messages.filter((m) => m.role === 'system').map((m) => textOf(m.content));
    const planText = planSystem.find((t) => t.includes('计划模式'));
    assert.ok(planText, '计划模式必须注入 plan system 段');
    assert.match(planText!, /不要调用任何会改变磁盘/);
    assert.match(planText!, /exit_plan_mode/);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('exit_plan_mode：走审批，批准后把 workMode 写回 chat', async () => {
  const ctx = createIsolatedTestContext('jsll-plan-exit-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_plan_exit',
      approvalPort: approvingPort(clock, approvals),
    });
    const session = service.createSession({
      title: '退出计划',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setWorkMode({ sessionId: session.id, mode: 'plan' });
    const turn = storage.createTurn({
      id: 'turn_plan_exit',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });

    const exec = createToolExecutor({
      service: {
        storage,
        requestAndAuditApproval: (input) => service.requestAndAuditApproval(input),
        recordFileChange: (c) => service.recordFileChange(c),
        setWorkMode: (input) => service.setWorkMode(input),
      },
    });

    const res = (await exec.executeTool(
      'exit_plan_mode',
      { summary: '先改配置再跑测试' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_exit' },
    )) as Record<string, unknown>;

    assert.equal(res.ok, true);
    assert.equal(res.workMode, 'chat');
    // 走了审批，且摘要里带上计划要点
    const req = approvals.find((r) => r.action.toolName === 'exit_plan_mode');
    assert.ok(req, 'exit_plan_mode 必须走审批');
    assert.match(req!.consequence, /先改配置再跑测试/);
    // 模式已切回 chat
    assert.equal(storage.getSession(session.id)?.workMode, 'chat');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('exit_plan_mode：不在计划模式时如实说明，不假装切换成功', async () => {
  const ctx = createIsolatedTestContext('jsll-plan-noop-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_plan_noop',
      approvalPort: approvingPort(clock, approvals),
    });
    const session = service.createSession({
      title: '对话模式',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_plan_noop',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });
    const exec = createToolExecutor({
      service: {
        storage,
        requestAndAuditApproval: (input) => service.requestAndAuditApproval(input),
        recordFileChange: (c) => service.recordFileChange(c),
        setWorkMode: (input) => service.setWorkMode(input),
      },
    });

    const res = (await exec.executeTool(
      'exit_plan_mode',
      {},
      { sessionId: session.id, turnId: turn.id, callId: 'call_noop' },
    )) as Record<string, unknown>;

    assert.equal(res.ok, false);
    assert.equal(res.reason, 'not_in_plan_mode');
    assert.equal(approvals.length, 0, '不在计划模式时不该弹审批');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('exit_plan_mode：带 plan 时落盘到工作区，返回路径与说明', async () => {
  const ctx = createIsolatedTestContext('jsll-plan-file-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_plan_file',
      approvalPort: approvingPort(clock, approvals),
    });
    const session = service.createSession({
      title: '计划落盘',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setWorkMode({ sessionId: session.id, mode: 'plan' });
    const turn = storage.createTurn({
      id: 'turn_plan_file',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });
    const exec = createToolExecutor({
      service: {
        storage,
        requestAndAuditApproval: (input) => service.requestAndAuditApproval(input),
        recordFileChange: (c) => service.recordFileChange(c),
        setWorkMode: (input) => service.setWorkMode(input),
      },
    });

    const planBody = '# 计划\n\n1. 先修执行闸\n2. 再补回归';
    const res = (await exec.executeTool(
      'exit_plan_mode',
      { summary: '先闸后测', plan: planBody },
      { sessionId: session.id, turnId: turn.id, callId: 'call_plan_file' },
    )) as Record<string, unknown>;

    assert.equal(res.ok, true);
    const planFile = String(res.planFile ?? '');
    assert.ok(planFile.length > 0, '必须返回计划文件路径');
    assert.ok(fs.existsSync(planFile), '计划文件必须真实存在');
    assert.equal(fs.readFileSync(planFile, 'utf8').trim(), planBody);
    assert.match(String(res.planFileNote ?? ''), /计划已保存/);
    // 计划目录在工作区内、且不是隐藏在工作区之外
    assert.ok(planFile.includes('.jiushililu'), '计划应落在工作区的 .jiushililu/plans 下');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('exit_plan_mode：approve_with_goal 自动落盘计划、创建 active+continuation Goal 并切换为 goal 模式', async () => {
  const ctx = createIsolatedTestContext('jsll-plan-goal-approve-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_plan_goal',
      approvalPort: approvingPort(clock, approvals, 'approve_with_goal'),
    });
    const session = service.createSession({
      title: '计划转目标',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setWorkMode({ sessionId: session.id, mode: 'plan' });
    const turn = storage.createTurn({
      id: 'turn_plan_goal',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });

    const exec = createToolExecutor({
      service: {
        storage,
        requestAndAuditApproval: (input) => service.requestAndAuditApproval(input),
        recordFileChange: (c) => service.recordFileChange(c),
        setWorkMode: (input) => service.setWorkMode(input),
        setSessionGoal: (input) => service.setSessionGoal(input),
      },
    });

    const planBody = '# 计划\n\n1. 拆解待办\n2. 实施并验证';
    const res = (await exec.executeTool(
      'exit_plan_mode',
      { summary: '按步骤推进直至全部完成', plan: planBody },
      { sessionId: session.id, turnId: turn.id, callId: 'call_plan_goal' },
    )) as Record<string, unknown>;

    assert.equal(res.ok, true);
    assert.equal(res.workMode, 'goal');
    assert.equal(res.goalActivated, true);
    const planFile = String(res.planFile ?? '');
    assert.ok(planFile.length > 0 && fs.existsSync(planFile), '必须落盘计划文件');
    assert.equal(storage.getSession(session.id)?.workMode, 'goal');

    const goal = storage.getSessionGoal(session.id);
    assert.ok(goal, '必须创建 SessionGoal');
    assert.equal(goal!.status, 'active');
    assert.equal(goal!.continuation, true);
    assert.match(goal!.objective, /按步骤推进直至全部完成/);
    assert.ok(goal!.objective.includes(planFile), 'Goal 目标应包含落盘计划文件路径');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('exit_plan_mode：未注入 setSessionGoal 且已有暂停/占位目标时，降级 storage 兜底并融入计划信息', async () => {
  const ctx = createIsolatedTestContext('jsll-plan-goal-fallback-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_plan_goal_fb',
      approvalPort: approvingPort(clock, approvals, 'approve_with_goal'),
    });
    const session = service.createSession({
      title: '兜底目标测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setWorkMode({ sessionId: session.id, mode: 'plan' });
    // 预置一个与会话标题一致且已暂停的旧 Goal
    storage.setSessionGoal(session.id, {
      objective: '兜底目标测试',
      status: 'paused',
      continuation: false,
    });
    const turn = storage.createTurn({
      id: 'turn_plan_goal_fb',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });

    // 刻意不传入 setSessionGoal，验证降级写 storage 兜底
    const exec = createToolExecutor({
      service: {
        storage,
        requestAndAuditApproval: (input) => service.requestAndAuditApproval(input),
        recordFileChange: (c) => service.recordFileChange(c),
        setWorkMode: (input) => service.setWorkMode(input),
      },
    });

    const res = (await exec.executeTool(
      'exit_plan_mode',
      { summary: '替换占位目标并恢复推进', plan: '# 方案\n- 步骤一' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_plan_goal_fb' },
    )) as Record<string, unknown>;

    assert.equal(res.ok, true);
    assert.equal(res.workMode, 'goal');
    assert.equal(res.goalActivated, true);
    const goal = storage.getSessionGoal(session.id);
    assert.ok(goal);
    assert.equal(goal!.status, 'active');
    assert.equal(goal!.continuation, true);
    assert.match(goal!.objective, /替换占位目标并恢复推进/);
    assert.ok(goal!.objective.includes(String(res.planFile)));
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('Plan 与 Goal 正交：Plan 阶段预挂 active+continuation 目标不提前续跑，普通批准后自动转入 goal', async () => {
  const ctx = createIsolatedTestContext('jsll-plan-goal-ortho-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const { port, seen } = recordingProvider();
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_plan_ortho',
      providerPort: port,
      approvalPort: approvingPort(clock, approvals, null),
    });
    const session = service.createSession({
      title: 'Plan+Goal正交',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setWorkMode({ sessionId: session.id, mode: 'plan' });
    service.setSessionGoal({
      sessionId: session.id,
      objective: '完成认证模块重构',
      status: 'active',
      continuation: true,
    });

    // Plan 模式下发一轮普通消息：绝不能触发自动续跑
    await service.send({ sessionId: session.id, text: '先帮我调研现有认证代码', providerId: 'p', modelId: 'm' });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(seen.length, 1, 'plan 模式下不应自动触发 goal 续跑');
    assert.equal(storage.getSession(session.id)?.workMode, 'plan');
    assert.equal(storage.getSessionGoal(session.id)?.rounds, 0);

    // 即使普通批准（reason: null），因已有 active+continuation Goal，退出 plan 后自动进入 goal
    const turn = storage.createTurn({
      id: 'turn_plan_ortho',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });
    const exec = createToolExecutor({
      service: {
        storage,
        requestAndAuditApproval: (input) => service.requestAndAuditApproval(input),
        recordFileChange: (c) => service.recordFileChange(c),
        setWorkMode: (input) => service.setWorkMode(input),
        setSessionGoal: (input) => service.setSessionGoal(input),
      },
    });
    const res = (await exec.executeTool(
      'exit_plan_mode',
      { summary: '改造 session-service 认证链路', plan: '# 认证改造计划\n1. 提取校验' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_plan_ortho' },
    )) as Record<string, unknown>;

    assert.equal(res.ok, true);
    assert.equal(res.workMode, 'goal');
    assert.equal(res.goalActivated, true);
    assert.equal(storage.getSession(session.id)?.workMode, 'goal');
    const goal = storage.getSessionGoal(session.id);
    assert.ok(goal);
    assert.equal(goal!.status, 'active');
    assert.equal(goal!.continuation, true);
    assert.match(goal!.objective, /完成认证模块重构/);
    assert.match(goal!.objective, /改造 session-service 认证链路/);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('exit_plan_mode：被拒绝时不抛异常、保持 plan 模式、不落盘计划文件', async () => {
  const ctx = createIsolatedTestContext('jsll-plan-denied-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_plan_denied',
      approvalPort: denyingPort(clock, approvals, '请先补充回滚方案'),
    });
    const session = service.createSession({
      title: '拒绝退出计划',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    service.setWorkMode({ sessionId: session.id, mode: 'plan' });
    const turn = storage.createTurn({
      id: 'turn_plan_denied',
      sessionId: session.id,
      providerId: 'p',
      modelId: 'm',
    });
    const exec = createToolExecutor({
      service: {
        storage,
        requestAndAuditApproval: (input) => service.requestAndAuditApproval(input),
        recordFileChange: (c) => service.recordFileChange(c),
        setWorkMode: (input) => service.setWorkMode(input),
        setSessionGoal: (input) => service.setSessionGoal(input),
      },
    });

    const res = (await exec.executeTool(
      'exit_plan_mode',
      { summary: '直接修改主流程', plan: '# 待定计划\n1. 修改' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_plan_denied' },
    )) as Record<string, unknown>;

    assert.equal(res.ok, false);
    assert.equal(res.approved, false);
    assert.equal(res.workMode, 'plan');
    assert.match(String(res.message ?? ''), /保持在计划模式/);
    assert.equal(storage.getSession(session.id)?.workMode, 'plan');
    assert.equal(storage.getSessionGoal(session.id), null);
    assert.equal(
      fs.existsSync(`${ctx.workspaceDir}/.jiushililu/plans`),
      false,
      '被拒绝时不应落盘计划文件',
    );
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
