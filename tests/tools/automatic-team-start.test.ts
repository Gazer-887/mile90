import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import type { ProviderTurnRequest } from '../../src/core/ports.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import {
  AUTOMATIC_TEAM_TITLE, type ApprovalRequest, type CollaborationStartInput, type CollaborationStartResult,
  type JsonValue, type PendingPlanTeam, type SendMessageResult, type Session, type SessionDetail, type Team,
  type TeamStatus, type TeamTemplate,
} from '../../src/shared/contracts.js';
import { createIpcTestHarness, type HarnessResult } from '../host/ipc-test-harness.js';

const automatic = { kind: 'team', mode: 'auto', title: AUTOMATIC_TEAM_TITLE } as const;
const providerId = 'test-local';
const modelId = 'coordinator';

function unwrap<T>(receipt: IpcEnvelope<T>): T {
  assert.ok(receipt.ok, JSON.stringify(receipt));
  return receipt.data;
}

function fixture(onTurn?: (h: HarnessResult, request: ProviderTurnRequest, signal: AbortSignal) => Promise<void>) {
  const h = createIpcTestHarness({ providerPort: {
    name: 'offline-automatic-team',
    async *streamTurn(request, signal) {
      await onTurn?.(h, request, signal);
      yield { type: 'text-delta', delta: '本轮完成' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  } });
  return h;
}

function saveModels(h: HarnessResult, models = [modelId, 'worker']) {
  h.runtime.storage.saveProviderConfig({
    id: providerId, name: '离线测试', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:19999/v1',
    defaultModelId: modelId, models,
  });
  h.runtime.updateSettings({ defaultProviderId: providerId, defaultModelId: modelId });
}

const createSession = async (h: HarnessResult, workMode: Session['workMode'] = 'chat') => unwrap(await h.invoke<Session>(
  IPC_CHANNELS.SESSION_CREATE, { workspaceRoot: h.runtime.layout.defaultWorkspaceDir, workMode },
));
const start = (h: HarnessResult, input: CollaborationStartInput) => h.invoke<CollaborationStartResult>(
  IPC_CHANNELS.COLLABORATION_START, input,
);
const send = (h: HarnessResult, sessionId: string, text: string) => h.invoke<SendMessageResult>(
  IPC_CHANNELS.SESSION_SEND, { sessionId, text, providerId, modelId },
);
const status = async (h: HarnessResult, team: Team) => unwrap(await h.invoke<TeamStatus>(
  IPC_CHANNELS.TEAM_STATUS, { teamId: team.id, actorSessionId: team.coordinatorSessionId },
));

function execute(h: HarnessResult, request: ProviderTurnRequest, signal: AbortSignal, tool: string, args: unknown) {
  return h.runtime.toolExecutor.executeTool(tool, args, {
    sessionId: request.sessionId, turnId: request.turnId, callId: `${request.callId}-${tool}`, signal,
  });
}

test('新会话从空队就绪，协调员用既有工具拉员、派活与导出名册', async () => {
  const task = '拆分兼容性核对';
  const next = '再核对一次边界';
  const brief = '核对工作区接口';
  const secondBrief = '补查空输入';
  const modelChoices: string[] = [];
  const workerPrompts: string[] = [];
  const workerWriteResults: JsonValue[] = [];
  let startContext: unknown;
  let added: unknown;
  let dispatched: unknown;
  let promoted: unknown;
  const h = fixture(async (harness, request, signal) => {
    modelChoices.push(request.modelId);
    const messages = request.messages.filter(({ role }) => role === 'system');
    const userText = request.messages.findLast(({ role }) => role === 'user')?.content;
    if (userText === task) {
      startContext = messages.find(({ content }) => typeof content === 'string' && content.includes('## 即时自动编队'))?.content;
      added = await execute(harness, request, signal, 'team', {
        action: 'add', name: 'worker', brief,
      });
    } else if (userText === next) {
      dispatched = await execute(harness, request, signal, 'post_message', { text: `@worker ${secondBrief}` });
      promoted = await execute(harness, request, signal, 'team', { action: 'promote_team' });
    } else if (harness.runtime.storage.getSession(request.sessionId)?.kind === 'member') {
      workerPrompts.push(String(userText));
      workerWriteResults.push(await execute(harness, request, signal, 'write_file', {
        path: 'untouched.txt', content: '不应写入',
      }));
    }
  });
  try {
    saveModels(h);
    const workspaceRoot = h.runtime.layout.defaultWorkspaceDir;
    const untouched = path.join(workspaceRoot, 'untouched.txt');
    fs.writeFileSync(untouched, '原文', 'utf8');
    const input = {
      requestId: 'automatic-new', createSession: { workspaceRoot },
      selection: { ...automatic, model: { providerId, modelId: 'worker' } },
    };
    const [first, replay] = (await Promise.all([start(h, input), start(h, input)])).map(unwrap);
    assert.ok(first?.team);
    const { session, team } = first;
    expect(first.status).toBe('ready');
    expect(replay).toEqual(first);
    expect(h.runtime.teamService.listTeams(true)).toHaveLength(1);
    expect(h.runtime.storage.getCollaborationStart(input.requestId)).toMatchObject({ teamId: team.id, status: 'ready' });
    expect((await status(h, team)).members).toEqual([expect.objectContaining({
      sessionId: session.id, role: 'coordinator', enableWrite: false,
    })]);
    expect(modelChoices).toEqual([]);

    expect(unwrap(await send(h, session.id, task)).turn.status).toBe('completed');
    expect(startContext).toEqual(expect.stringContaining('team(action="add")'));
    expect(added).toMatchObject({ ok: true, added: [{ name: 'worker', role: 'executor' }] });
    const waitForWorker = (turns: number) => vi.waitFor(async () => {
      const member = (await status(h, team)).members.find(({ name }) => name === 'worker');
      expect(member).toMatchObject({ state: 'waiting', enableWrite: false, enableMcp: false, enableSubagent: false });
      expect(h.runtime.storage.listTurns(member!.sessionId).map(({ status: state }) => state)).toEqual(
        Array.from({ length: turns }, () => 'completed'),
      );
    });
    await waitForWorker(1);
    expect(workerPrompts[0]).toContain(brief);

    expect(unwrap(await send(h, session.id, next)).turn.status).toBe('completed');
    expect(dispatched).toMatchObject({ ok: true, mentions: ['worker'] });
    expect(promoted).toMatchObject({ ok: true, draft: { members: [{ name: 'worker' }] } });
    await waitForWorker(2);
    expect(workerPrompts[1]).toContain(secondBrief);
    expect(modelChoices).toEqual([modelId, 'worker', modelId, 'worker']);
    expect(workerWriteResults).toEqual([1, 2].map(() => expect.objectContaining({
      ok: false, code: 'UNSUPPORTED', detail: 'team_member_denied',
    })));
    expect(fs.readFileSync(untouched, 'utf8')).toBe('原文');
  } finally {
    await h.cleanupAsync();
  }
});

test('启动与计划预选的 IPC 拒收混搭变体和未知字段', async () => {
  const h = fixture();
  try {
    const session = await createSession(h, 'plan');
    const create = { workspaceRoot: session.workspaceRoot };
    const invalid = [
      { ...automatic, title: '替换自动编队标题' },
      { ...automatic, mode: 'unknown' },
      { ...automatic, templateId: 'some-template' },
      { ...automatic, members: [] },
      { ...automatic, unknownField: true },
      { ...automatic, model: { preference: 'fast-affordable', unknownField: true } },
    ];
    for (const [index, selection] of invalid.entries()) {
      const requestId = `invalid-${index}`;
      expect(await h.invoke(IPC_CHANNELS.COLLABORATION_START, { requestId, createSession: create, selection }))
        .toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
      expect(await h.invoke(IPC_CHANNELS.SESSION_SET_PENDING_PLAN_TEAM, {
        sessionId: session.id, draft: { requestId, selection },
      })).toMatchObject({ ok: false, error: { code: 'VALIDATION_ERROR' } });
      expect(h.runtime.storage.getCollaborationStart(requestId)).toBeNull();
    }
    const draft = { requestId: 'valid-plan', selection: { ...automatic, model: { preference: 'fast-affordable' } } };
    expect(unwrap(await h.invoke(IPC_CHANNELS.SESSION_SET_PENDING_PLAN_TEAM, { sessionId: session.id, draft }))).toEqual(draft);
    const directInput = { requestId: 'blocked-in-plan', selection: automatic };
    for (const target of [{ sessionId: session.id }, { createSession: { ...create, workMode: 'plan' as const } }]) {
      expect(await start(h, { ...directInput, ...target })).toMatchObject({
        ok: false, error: { code: 'VALIDATION_ERROR', message: expect.stringContaining('计划模式') },
      });
    }
    expect(h.runtime.storage.getCollaborationStart(directInput.requestId)).toBeNull();
    expect(h.runtime.storage.listSessions(null).map(({ id }) => id)).toEqual([session.id]);
    expect(h.runtime.teamService.listTeams(true)).toHaveLength(0);
  } finally {
    await h.cleanupAsync();
  }
});

test('旧空选择可重放历史就绪结果，新的同形状申请零写入', async () => {
  const h = fixture();
  try {
    const session = await createSession(h);
    const input = { requestId: 'legacy-empty-start', sessionId: session.id, selection: { kind: 'team', title: '历史团队' } } as const;
    const storage = h.runtime.storage;
    storage.reserveCollaborationStart(input.requestId, session.id, JSON.stringify(input));
    const history = storage.createCollaborationTeam(input.requestId, { coordinatorSessionId: session.id, title: input.selection.title });
    storage.setCollaborationStart(input.requestId, history.id, 'ready');

    expect(unwrap(await start(h, input))).toMatchObject({ status: 'ready', team: history, session: { id: session.id } });
    for (const selection of [input.selection, { ...input.selection, members: [] }]) {
      const fresh = { requestId: 'fresh-legacy-empty', createSession: { workspaceRoot: session.workspaceRoot }, selection };
      expect(await start(h, fresh)).toMatchObject({
        ok: false, error: { code: 'VALIDATION_ERROR', message: expect.stringContaining('请选择队伍模板或添加成员') },
      });
      expect(storage.getCollaborationStart(fresh.requestId)).toBeNull();
    }
    expect(storage.listSessions(null).map(({ id }) => id)).toEqual([session.id]);
    expect(h.runtime.teamService.listTeams(true).map(({ id }) => id)).toEqual([history.id]);
  } finally {
    await h.cleanupAsync();
  }
});

test('普通计划轮保留团队只读查询，拒绝直接变更和钩子改写', async () => {
  const task = '核对计划模式的团队入口';
  const results: JsonValue[] = [];
  const add = { action: 'add', name: 'reviewer', brief: '检查接口' };
  const h = fixture(async (harness, request, signal) => {
    if (request.messages.findLast(({ role }) => role === 'user')?.content !== task) return;
    const run = (args: unknown) => execute(harness, request, signal, 'team', args);
    results.push(await run({ action: 'create', title: '测试团队' }));
    results.push(await run(add));
    results.push(await run({ action: 'list_saved' }));
    if (harness.runtime.storage.getSession(request.sessionId)?.workMode === 'plan') {
      results.push(await run({ action: 'list_saved', title: '钩子改写探针' }));
    }
  });
  const trigger = h.runtime.hookEngine.trigger.bind(h.runtime.hookEngine);
  const hook = vi.spyOn(h.runtime.hookEngine, 'trigger').mockImplementation((input) => {
    if (input.event === 'PreToolUse' && input.target === 'team' &&
      (input.payload?.toolArgs as { title?: string } | undefined)?.title === '钩子改写探针') {
      return Promise.resolve({
        blocked: false, decision: 'allow', updatedInput: { ...add, name: 'other-reviewer' }, additionalContext: null, reason: null,
        executedCount: 1, skippedUntrustedCount: 0,
      });
    }
    return trigger(input);
  });
  try {
    saveModels(h);
    const session = await createSession(h, 'plan');
    expect(unwrap(await send(h, session.id, task)).turn.status).toBe('completed');
    const blocked = expect.objectContaining({ ok: false, code: 'VALIDATION_ERROR', detail: 'team_write_in_plan' });
    expect(results).toEqual([blocked, blocked, expect.objectContaining({ ok: true, catalog: expect.any(Object) }), blocked]);
    expect(hook).toHaveBeenCalledWith(expect.objectContaining({ event: 'PreToolUse', target: 'team',
      payload: { toolName: 'team', toolArgs: { action: 'list_saved', title: '钩子改写探针' } },
    }));
    expect(h.runtime.teamService.listTeams(true)).toHaveLength(0);
    expect(h.runtime.toolExecutor.getSchemas({ sessionId: session.id }).find(({ name }) => name === 'team')).toMatchObject({
      parameters: { properties: { action: { enum: ['status', 'models', 'list_saved', 'preview', 'promote_team'] } } },
    });

    unwrap(await h.invoke(IPC_CHANNELS.SESSION_SET_WORK_MODE, { sessionId: session.id, mode: 'chat' }));
    expect(unwrap(await send(h, session.id, task)).turn.status).toBe('completed');
    expect(results.slice(4)).toMatchObject([{ ok: true, created: true }, { ok: true, added: [{ name: 'reviewer' }] }, { ok: true }]);
    const [team] = h.runtime.teamService.listTeams(false);
    assert.ok(team);
    await vi.waitFor(async () => expect((await status(h, team)).members).toContainEqual(expect.objectContaining({
      name: 'reviewer', state: 'waiting',
    })));
  } finally {
    hook.mockRestore();
    await h.cleanupAsync();
  }
});

test('另一窗口先用模板建队时即时编队复用，并将重试绑定到原队', async () => {
  const h = fixture();
  try {
    const session = await createSession(h);
    const otherWindow = h.addWindow(102);
    const sender = { sender: otherWindow.webContents, senderFrame: otherWindow.webContents.mainFrame };
    const target = { sessionId: session.id };
    const template = unwrap(await h.invoke<TeamTemplate>(IPC_CHANNELS.TEAM_TEMPLATE_SAVE, {
      name: '已保存队伍', members: [{ name: '核对员', role: 'verifier', modelId: null,
        enableWrite: false, enableMcp: false, enableSubagent: false, workspaceMode: 'inherit', brief: null }],
    }));
    expect(unwrap(await h.invoke(IPC_CHANNELS.TEAM_GET_BY_SESSION, target))).toBeNull();
    const legacy = { kind: 'team', title: template.name, templateId: template.id } as const;
    const result = unwrap(await h.invoke<CollaborationStartResult>(IPC_CHANNELS.COLLABORATION_START, {
      ...target, requestId: 'other-window-started', selection: legacy,
    }, sender));
    assert.ok(result.team);
    expect(result.status).toBe('ready');
    expect((await status(h, result.team)).members.map(({ name }) => name)).toEqual(['coordinator', '核对员']);

    const input = { ...target, requestId: 'race-reuse', selection: automatic };
    expect(unwrap(await start(h, input))).toEqual(result);
    expect(unwrap(await start(h, input))).toEqual(result);
    expect(h.runtime.storage.getCollaborationStartForTeam(result.team.id)?.id).toBe('other-window-started');
    expect(await start(h, { ...input, selection: legacy })).toMatchObject({
      ok: false, error: { code: 'VALIDATION_ERROR', message: expect.stringContaining('内容不同') },
    });
    expect(unwrap(await start(h, { ...input, requestId: 'second-template', selection: legacy })))
      .toMatchObject({ status: 'failed', team: null, error: expect.stringContaining('已有团队') });
    expect(h.runtime.teamService.listTeams(true).map(({ id }) => id)).toEqual([result.team.id]);

    unwrap(await h.invoke(IPC_CHANNELS.TEAM_DISBAND, { teamId: result.team.id, actorSessionId: session.id }));
    expect(await start(h, input)).toMatchObject({
      ok: false, error: { code: 'VALIDATION_ERROR', message: expect.stringContaining('组队已经结束') },
    });
    expect(h.runtime.teamService.listTeams(false)).toHaveLength(0);
    expect(h.runtime.teamService.listTeams(true).map(({ id }) => id)).toEqual([result.team.id]);
  } finally {
    await h.cleanupAsync();
  }
});

test('模型不可用的原申请按原 ID 重试，正在活动的另一队不会抢走申请', async () => {
  const h = fixture();
  try {
    saveModels(h);
    const session = await createSession(h);
    const input = {
      sessionId: session.id, requestId: 'auto-retry',
      selection: { ...automatic, model: { providerId, modelId: 'missing-worker' } },
    };
    expect(unwrap(await start(h, input))).toMatchObject({
      status: 'failed', team: null, error: expect.stringContaining('不在已配置清单'),
    });
    expect(h.runtime.teamService.listTeams(true)).toHaveLength(0);
    const current = unwrap(await h.invoke<Team>(IPC_CHANNELS.TEAM_CREATE, {
      coordinatorSessionId: session.id, title: '会话已有团队',
    }));
    expect(unwrap(await start(h, input))).toMatchObject({ status: 'failed', team: null });
    expect(h.runtime.storage.getCollaborationStart(input.requestId)).toMatchObject({ status: 'failed', teamId: null });
    expect(h.runtime.teamService.listTeams(false).map(({ id }) => id)).toEqual([current.id]);
    unwrap(await h.invoke(IPC_CHANNELS.TEAM_DISBAND, { teamId: current.id, actorSessionId: session.id }));

    saveModels(h, [modelId, 'missing-worker']);
    const ready = unwrap(await start(h, input));
    expect(ready).toMatchObject({ status: 'ready', session: { id: session.id }, team: { title: AUTOMATIC_TEAM_TITLE } });
    expect(h.runtime.storage.getCollaborationStart(input.requestId)).toMatchObject({ status: 'ready', teamId: ready.team?.id });
    expect(unwrap(await start(h, input))).toEqual(ready);
    expect(h.runtime.teamService.listTeams(false).map(({ id }) => id)).toEqual([ready.team?.id]);
  } finally {
    await h.cleanupAsync();
  }
});

test.each(['approved', 'denied', 'revoked', 'rollback'] as const)('计划态即时编队依真实审批处理 %s', async (outcome) => {
  const requestId = `auto-plan-${outcome}`;
  const planning = '先给我实施计划';
  let session: Session | undefined;
  let sent: ReturnType<typeof send> | undefined;
  let planResult: unknown;
  const h = fixture(async (harness, request, signal) => {
    if (request.messages.findLast(({ role }) => role === 'user')?.content === planning) {
      planResult = await execute(harness, request, signal, 'exit_plan_mode', { summary: '核对实施顺序' });
    }
  });
  const append = h.runtime.storage.appendTeamMessage.bind(h.runtime.storage);
  const failure = outcome === 'rollback' ? vi.spyOn(h.runtime.storage, 'appendTeamMessage').mockImplementation((input) => {
    if (input.kind === 'system' && input.text.endsWith('就绪。')) throw new Error('写入就绪通知失败');
    return append(input);
  }) : null;
  try {
    saveModels(h);
    session = await createSession(h, 'plan');
    const sessionId = session.id;
    const draft = { requestId, selection: automatic } satisfies PendingPlanTeam;
    const stage = async (draft: PendingPlanTeam | null) => unwrap(await h.invoke<PendingPlanTeam | null>(
      IPC_CHANNELS.SESSION_SET_PENDING_PLAN_TEAM, { sessionId, draft },
    ));
    expect(await stage(draft)).toEqual(draft);
    sent = send(h, sessionId, planning);
    const approval = await vi.waitFor(async () => {
      const pending = unwrap(await h.invoke<ApprovalRequest[]>(IPC_CHANNELS.SESSION_PENDING_APPROVALS, { sessionId }));
      const request = pending.find(({ action }) => action.toolName === 'exit_plan_mode');
      assert.ok(request);
      return request;
    });
    expect(approval.consequence).toContain(`批准执行后将自动启动团队：${AUTOMATIC_TEAM_TITLE}`);
    expect(h.runtime.teamService.listTeams(true)).toHaveLength(0);
    expect(h.runtime.storage.getCollaborationStart(requestId)).toBeNull();
    if (outcome === 'revoked') expect(await stage(null)).toBeNull();
    unwrap(await h.invoke(IPC_CHANNELS.SESSION_RESPOND_APPROVAL, {
      sessionId, approvalId: approval.id, decision: outcome === 'denied' ? 'denied' : 'approved',
    }));
    expect(unwrap(await sent).turn.status).toBe('completed');
    const detail = unwrap(await h.invoke<SessionDetail>(IPC_CHANNELS.SESSION_GET, { sessionId }));
    expect(detail.pendingPlanTeam).toEqual(outcome === 'denied' ? draft : null);
    expect(detail.session.workMode).toBe(outcome === 'denied' ? 'plan' : 'chat');
    const teams = h.runtime.teamService.listTeams(true);
    if (outcome === 'approved') {
      expect(planResult).toMatchObject({ ok: true, message: expect.stringContaining('team(action="add")') });
      expect(teams).toHaveLength(1);
      expect(h.runtime.storage.getCollaborationStart(requestId)).toMatchObject({ status: 'ready', teamId: teams[0]!.id });
      expect((await status(h, teams[0]!)).members.map(({ role }) => role)).toEqual(['coordinator']);
    } else if (outcome === 'rollback') {
      expect(teams).toEqual([expect.objectContaining({ archivedAt: expect.any(String) })]);
      expect(h.runtime.storage.getCollaborationStart(requestId)).toMatchObject({ status: 'failed', teamId: teams[0]!.id });
      expect(detail.events).toContainEqual(expect.objectContaining({
        type: 'session.plan_team_changed', payload: { draft: null, error: '写入就绪通知失败' },
      }));
      expect(h.runtime.teamService.listTeams(false)).toHaveLength(0);
      expect(unwrap(await send(h, sessionId, '继续聊')).assistantMessage?.content).toBe('本轮完成');
    } else {
      expect(planResult).toMatchObject({ ok: outcome === 'revoked' });
      expect(teams).toHaveLength(0);
      expect(h.runtime.storage.getCollaborationStart(requestId)).toBeNull();
    }
  } finally {
    failure?.mockRestore();
    try {
      if (session) h.runtime.service.stop(session.id);
      if (sent) await Promise.allSettled([sent]);
    } finally {
      await h.cleanupAsync();
    }
  }
});
