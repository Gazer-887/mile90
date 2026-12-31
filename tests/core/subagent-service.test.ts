import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import type { ProviderPort, ProviderStreamChunk, ProviderTurnRequest } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { AgentProfileStore, SubagentService } from '../../src/core/subagent/index.js';
import { TeamService } from '../../src/core/team-service.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import type { SubagentEvent } from '../../src/shared/contracts.js';
import { GENUI_TEACHING_TEXT } from '../../src/shared/genui/teaching.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function setupSubagentHarness(options?: {
  defaultRelation?: 'independent' | 'team';
  onTurn?: (
    req: ProviderTurnRequest,
    signal: AbortSignal,
  ) => Promise<string> | string;
}) {
  const ctx = createIsolatedTestContext('jsll-subagent-svc-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  storage.saveProviderConfig({
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'anthropic',
    baseUrl: 'https://api.deepseek.com/anthropic',
    defaultModelId: 'deepseek-chat',
  });

  const capturedRequests: ProviderTurnRequest[] = [];
  const providerPort: ProviderPort = {
    name: 'mock-subagent-provider',
    async *streamTurn(request, signal): AsyncIterable<ProviderStreamChunk> {
      capturedRequests.push(request);
      const reply = options?.onTurn
        ? await options.onTurn(request, signal)
        : `子任务完成: ${request.sessionId}`;
      if (signal.aborted) {
        return;
      }
      yield { type: 'text-delta', delta: reply };
      yield {
        type: 'usage',
        usage: {
          callId: request.callId,
          role: 'main',
          providerId: request.providerId,
          modelId: request.modelId,
          status: 'completed',
          inputTokens: 100,
          outputTokens: 40,
          cacheReadTokens: 20,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 140,
          cacheInclusion: 'inclusive',
        },
      };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };

  const service = new SessionService({
    storage,
    providerPort,
    clock,
  });
  const teamService = new TeamService({
    storage,
    clock,
    runner: service.createTeamRunner(),
  });
  service.attachTeamHooks(teamService.asTurnHooks());

  const profileStore = new AgentProfileStore({ dataDir: ctx.dataDir, clock });
  const events: SubagentEvent[] = [];
  let defaultRelation: 'independent' | 'team' = options?.defaultRelation ?? 'independent';

  const subagentService = new SubagentService({
    storage,
    profileStore,
    clock,
    runner: service.createSubagentRunner(),
    teamService,
    getDefaultRelation: () => defaultRelation,
    onEvent: (evt) => events.push(evt),
  });
  service.attachSubagentHooks(subagentService.asTurnHooks());

  const executor = createToolExecutor({
    service: {
      storage,
      requestAndAuditApproval: (input) => service.requestAndAuditApproval(input),
      recordFileChange: (c) => service.recordFileChange(c),
    },
    team: teamService,
    subagent: subagentService,
    teamWriteGuard: (sid) =>
      teamService.describeWriteDenial(sid) ?? subagentService.describeWriteDenial(sid),
    clock,
  });

  return {
    ctx,
    clock,
    storage,
    service,
    teamService,
    profileStore,
    subagentService,
    executor,
    events,
    capturedRequests,
    setDefaultRelation: (rel: 'independent' | 'team') => {
      defaultRelation = rel;
    },
    cleanup: () => {
      storage.close();
      ctx.cleanup();
    },
  };
}

test('Tier 1 执行、GENUI 跳过、1→2 向上泛化提炼并保留对话历史、跨主会话隔离', async () => {
  const h = setupSubagentHarness({
    onTurn: (req) => {
      if (req.messages.some((m) => m.role === 'user' && String(m.content).includes('审查'))) {
        return '## 审查结论\n- 发现 1 处边界问题';
      }
      return '续聊回答';
    },
  });
  try {
    const main1 = h.storage.createSession({
      title: '主会话1',
      workspaceRoot: h.ctx.workspaceDir,
      permissionMode: 'full',
    });
    const main2 = h.storage.createSession({
      title: '主会话2',
      workspaceRoot: h.ctx.workspaceDir,
      permissionMode: 'full',
    });

    // Tier 1：带「专门负责」提示 -> suggestPromote=true
    const res1 = await h.subagentService.runSubagent({
      parentSessionId: main1.id,
      task: '以后专门负责审查 src/core/sqlite-storage.ts 的边界条件',
      enableWrite: false,
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.tier, 'ephemeral');
    assert.equal(res1.status, 'done');
    assert.equal(res1.suggestPromote, true);
    assert.ok(res1.output.includes('审查结论'));
    assert.ok(res1.usage && res1.usage.totalTokens === 140);

    // 验证 kind='subagent' 未注入 GENUI_TEACHING_TEXT
    const childReq = h.capturedRequests.find((r) => r.sessionId === res1.childSessionId);
    assert.ok(childReq);
    assert.equal(
      childReq.messages.some(
        (m) => m.role === 'system' && String(m.content).includes(GENUI_TEACHING_TEXT.slice(0, 20)),
      ),
      false,
      'kind=subagent 不得注入 GENUI_TEACHING_TEXT',
    );

    // 1→2 升格草稿：自动去特化抽象生成通用中文名、slug、默认 project 作用域
    const draft = h.subagentService.buildPromoteDraft(res1.runId);
    assert.equal(draft.scope, 'project');
    assert.equal(draft.name, '代码审查专员');
    assert.equal(draft.slug, 'code-reviewer');
    assert.equal(draft.autoMatch, true);
    assert.equal(draft.systemPrompt.includes('sqlite-storage.ts'), false, '升格草稿应去除单次文件特化路径');

    // 确认升格：落盘 .md 并原地更新 subagent_runs，保留原 childSessionId 与上下文
    const promoted = h.subagentService.promoteRun(draft);
    assert.equal(promoted.run.tier, 'persistent');
    assert.equal(promoted.run.agentSlug, 'code-reviewer');
    assert.equal(promoted.run.childSessionId, res1.childSessionId);
    assert.ok(fs.existsSync(promoted.profile.filePath));
    assert.ok(h.storage.listMessages(res1.childSessionId).length >= 2, '原对话上下文必须保留');

    // 同主会话 main1 再调用 code-reviewer -> 复用同一个 childSessionId 续聊
    const resFollowUp = await h.subagentService.runSubagent({
      parentSessionId: main1.id,
      agentSlug: 'code-reviewer',
      task: '继续核对事务回滚',
    });
    assert.equal(resFollowUp.childSessionId, res1.childSessionId, '同主会话同 slug 应复用子会话续聊');

    // 跨主会话 main2 调用同一 code-reviewer -> 必须开洁净新子会话
    const resIsolated = await h.subagentService.runSubagent({
      parentSessionId: main2.id,
      agentSlug: 'code-reviewer',
      task: '在新主会话做代码审查',
    });
    assert.notEqual(resIsolated.childSessionId, res1.childSessionId, '跨主会话必须隔离');
    assert.equal(h.storage.listMessages(resIsolated.childSessionId).length, 2, '新主会话应从洁净子会话起步');

    // main 会话系统提示注入可用 Tier 2 目录与路由纪律
    await h.service.send({ sessionId: main2.id, text: '你好' });
    const mainReq = h.capturedRequests.find((r) => r.sessionId === main2.id);
    assert.ok(mainReq);
    const systemText = mainReq.messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n');
    assert.ok(systemText.includes('code-reviewer'));
    assert.ok(systemText.includes('suggestPromote'));
  } finally {
    h.cleanup();
  }
});

test('工具裁剪与防递归：subagent 工具仅对 main 暴露，只读子代理写工具两层拒掉', async () => {
  const h = setupSubagentHarness();
  try {
    const main = h.storage.createSession({
      title: '主会话',
      workspaceRoot: h.ctx.workspaceDir,
      permissionMode: 'full',
    });
    const side = h.storage.createSession({
      kind: 'side',
      parentSessionId: main.id,
      title: '侧边',
      workspaceRoot: h.ctx.workspaceDir,
    });

    const res = await h.subagentService.runSubagent({
      parentSessionId: main.id,
      task: '只读排查',
      enableWrite: false,
    });

    const mainSchemas = h.executor.getSchemas({ sessionId: main.id }).map((s) => s.name);
    const sideSchemas = h.executor.getSchemas({ sessionId: side.id }).map((s) => s.name);
    const childSchemas = h.executor.getSchemas({ sessionId: res.childSessionId }).map((s) => s.name);

    assert.ok(mainSchemas.includes('subagent'), 'main 会话应暴露 subagent');
    assert.equal(sideSchemas.includes('subagent'), false, 'side 会话不暴露 subagent');
    assert.equal(childSchemas.includes('subagent'), false, 'subagent 子会话禁 subagent 防递归');
    assert.equal(childSchemas.includes('team'), false, 'subagent 子会话禁 team 防递归');
    assert.equal(childSchemas.includes('write_file'), false, 'enableWrite=false 裁剪 write_file');
    assert.equal(childSchemas.includes('run_command'), false, 'enableWrite=false 裁剪 run_command');

    // 硬调拦截
    const hardSubagentCall = (await h.executor.executeTool(
      'subagent',
      { action: 'run', task: 'nested' },
      { sessionId: res.childSessionId, turnId: 't1', callId: 'c1' },
    )) as { ok: boolean; code: string };
    assert.equal(hardSubagentCall.ok, false);
    assert.equal(hardSubagentCall.code, 'UNSUPPORTED');

    const hardTeamCall = (await h.executor.executeTool(
      'team',
      { action: 'apply', title: 'nested' },
      { sessionId: res.childSessionId, turnId: 't1', callId: 'c1b' },
    )) as { ok: boolean; code: string; detail?: string };
    assert.equal(hardTeamCall.ok, false);
    assert.equal(hardTeamCall.code, 'UNSUPPORTED');
    assert.equal(hardTeamCall.detail, 'subagent_policy_denied');

    const hardWriteCall = (await h.executor.executeTool(
      'write_file',
      { path: 'evil.txt', content: 'x' },
      { sessionId: res.childSessionId, turnId: 't1', callId: 'c2' },
    )) as { ok: boolean; code: string };
    assert.equal(hardWriteCall.ok, false);
    assert.equal(hardWriteCall.code, 'UNSUPPORTED');
  } finally {
    h.cleanup();
  }
});

test('旧自动入队设置下点名仍单独派活，明确合入指令才创建团队', async () => {
  const h = setupSubagentHarness({ defaultRelation: 'team' });
  try {
    const mainA = h.storage.createSession({
      title: '主会话A',
      workspaceRoot: h.ctx.workspaceDir,
      permissionMode: 'full',
    });
    h.subagentService.saveProfile({
      slug: 'team-helper',
      name: '团队专员',
      description: '跟随全局默认入队',
      systemPrompt: '协助研发',
      scope: 'global',
      relationMode: 'inherit',
    });

    const independent = await h.subagentService.runSubagent({
      parentSessionId: mainA.id,
      agentSlug: 'team-helper',
      task: '开始团队任务',
    });
    assert.equal(independent.ok, true);
    assert.equal(h.storage.getSession(independent.childSessionId)?.kind, 'subagent');
    assert.equal(h.teamService.getTeamByCoordinatorSession(mainA.id), null);

    const mainB = h.storage.createSession({
      title: '主会话B',
      workspaceRoot: h.ctx.workspaceDir,
      permissionMode: 'full',
    });
    await h.subagentService.runSubagent({
      parentSessionId: mainB.id,
      agentName: '调研甲',
      task: '调研接口',
    });
    await h.subagentService.runSubagent({
      parentSessionId: mainB.id,
      agentName: '调研乙',
      task: '调研存储',
    });

    const mergedTeam = await h.subagentService.mergeToTeam(mainB.id, '合入后的团队');
    assert.equal(mergedTeam.title, '合入后的团队');
    const members = h.teamService.getStatus(mergedTeam.id).members;
    assert.ok(members.some((m) => m.name.includes('调研甲')));
    assert.ok(members.some((m) => m.name.includes('调研乙')));
  } finally {
    h.cleanup();
  }
});

test('stopRun 真中断子会话与 listPendingApprovals 待决审批上浮', async () => {
  const h = setupSubagentHarness({
    onTurn: async (_req, signal) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return '';
    },
  });
  try {
    const main = h.storage.createSession({
      title: '主会话',
      workspaceRoot: h.ctx.workspaceDir,
      permissionMode: 'ask',
    });

    const runningPromise = h.subagentService.runSubagent({
      parentSessionId: main.id,
      agentName: '长任务子代理',
      task: '阻塞等待取消',
    });

    // 等待 run.created 事件落库
    await new Promise((r) => setTimeout(r, 20));
    const runs = h.subagentService.listRuns(main.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.status, 'running');

    const stopRes = h.subagentService.stopRun(runs[0]!.id);
    assert.equal(stopRes.stopped, true);

    const outcome = await runningPromise;
    assert.equal(outcome.status, 'stopped');

    // 验证待决审批上浮
    const childTurn = h.storage.createTurn({
      id: 'turn_appr_1',
      sessionId: outcome.childSessionId,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    h.storage.recordApprovalAudit({
      id: 'aud_sub_1',
      approvalId: 'appr_sub_1',
      sessionId: outcome.childSessionId,
      turnId: childTurn.id,
      callId: 'call_sub_1',
      actionDigest: 'dig_1',
      toolName: 'write_file',
      actionType: 'write',
      normalizedPath: path.join(h.ctx.workspaceDir, 'a.txt'),
      summary: '写入 a.txt',
      decision: 'pending',
      decidedByProcessId: null,
      reason: null,
      auditOnly: true,
      requestedAt: h.clock.nowIso(),
      decidedAt: null,
    });

    const pending = h.subagentService.listPendingApprovals(main.id);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.approvalId, 'appr_sub_1');
    assert.equal(pending[0]!.sessionId, outcome.childSessionId);
    assert.equal(pending[0]!.agentName, '长任务子代理');
  } finally {
    h.cleanup();
  }
});

test('setRunModel 拒绝临时子代理，并支持 fast-affordable 绕过同步 resolveModel 在下一轮生效', async () => {
  const ctx = createIsolatedTestContext('jsll-subagent-pref-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    storage.saveProviderConfig({
      id: 'p-expensive', name: 'Expensive', protocol: 'anthropic',
      baseUrl: 'https://exp.example', defaultModelId: 'exp-1', models: ['exp-1'],
    });
    storage.saveProviderConfig({
      id: 'p-cheap', name: 'Cheap', protocol: 'anthropic',
      baseUrl: 'https://cheap.example', defaultModelId: 'cheap-1', models: ['cheap-1'],
    });
    const requests: ProviderTurnRequest[] = [];
    const providerPort: ProviderPort = {
      name: 'pref-port',
      async *streamTurn(request): AsyncIterable<ProviderStreamChunk> {
        requests.push(request);
        yield { type: 'text-delta', delta: '完成' };
        yield { type: 'finish', finishReason: 'stop' };
      },
      getCachedModelMetadata: (providerId, modelId) => ({
        providerId,
        modelId,
        displayName: modelId,
        contextWindowTokens: null,
        reasoningEfforts: null,
        defaultReasoningEffort: null,
        supportsStreaming: true,
        supportsReasoning: null,
        supportsToolCalling: true,
        pricing: {
          currency: 'USD',
          inputPerMillion: providerId === 'p-cheap' ? 0.1 : 5.0,
          cacheHitInputPerMillion: null,
          outputPerMillion: providerId === 'p-cheap' ? 0.2 : 15.0,
          sourceNote: null,
        },
      }),
    };
    const service = new SessionService({
      storage,
      providerPort,
      credentialPort: {
        hasKey: async () => true,
        getKey: async () => 'k',
        setKey: async () => undefined,
        deleteKey: async () => undefined,
      },
      clock,
    });
    const profileStore = new AgentProfileStore({ dataDir: ctx.dataDir, clock });
    profileStore.saveProfile({
      slug: 'helper-pro', name: '专员甲', description: '助手', systemPrompt: '你是助手。',
      scope: 'global', enableWrite: false, enableMcp: false, workspaceMode: 'inherit', autoMatch: false,
    });
    const events: SubagentEvent[] = [];
    const subagentService = new SubagentService({
      storage,
      profileStore,
      clock,
      onEvent: (event) => events.push(event),
      runner: {
        ...service.createSubagentRunner(),
        resolveModel: (sid, choice) => service.resolveCollaborationModel(sid, choice),
      },
    });
    service.attachSubagentHooks(subagentService.asTurnHooks());

    const main = storage.createSession({
      title: '主会话', workspaceRoot: ctx.workspaceDir, providerId: 'p-expensive', modelId: 'exp-1',
    });
    const eph = await subagentService.runSubagent({ parentSessionId: main.id, agentName: '临时工', task: '查一下' });
    assert.throws(
      () => subagentService.setRunModel(eph.runId, { providerId: 'p-cheap', modelId: 'cheap-1' }),
      /临时子代理/,
    );
    assert.equal(
      subagentService.listRuns(main.id).find((r) => r.id === eph.runId)?.pendingModel,
      null,
    );

    const per1 = await subagentService.runSubagent({
      parentSessionId: main.id, agentSlug: 'helper-pro', task: '第一轮',
    });
    assert.equal(requests.at(-1)?.providerId, 'p-expensive');

    // 先设指定模型：listRuns 与 run.updated 事件都必须带回 pendingModel，设为 null 则清除
    subagentService.setRunModel(per1.runId, { providerId: 'p-cheap', modelId: 'cheap-1' });
    assert.deepEqual(
      subagentService.listRuns(main.id).find((r) => r.id === per1.runId)?.pendingModel,
      { providerId: 'p-cheap', modelId: 'cheap-1' },
    );
    const lastExactEvt = events.at(-1);
    assert.equal(lastExactEvt?.type, 'run.updated');
    if (lastExactEvt?.type === 'run.updated') {
      assert.deepEqual(lastExactEvt.run.pendingModel, { providerId: 'p-cheap', modelId: 'cheap-1' });
    }

    subagentService.setRunModel(per1.runId, null);
    assert.equal(
      subagentService.listRuns(main.id).find((r) => r.id === per1.runId)?.pendingModel,
      null,
    );

    // 再设 fast-affordable 偏好：回读也必须保持该偏好，并在下轮消耗后清回 null
    subagentService.setRunModel(per1.runId, { preference: 'fast-affordable' });
    assert.deepEqual(
      subagentService.listRuns(main.id).find((r) => r.id === per1.runId)?.pendingModel,
      { preference: 'fast-affordable' },
    );
    const per2 = await subagentService.runSubagent({
      parentSessionId: main.id, agentSlug: 'helper-pro', task: '第二轮',
    });
    assert.equal(per2.ok, true);
    assert.equal(requests.at(-1)?.providerId, 'p-cheap');
    assert.equal(requests.at(-1)?.modelId, 'cheap-1');
    assert.equal(
      subagentService.listRuns(main.id).find((r) => r.id === per1.runId)?.pendingModel,
      null,
      '续聊消耗待用模型后，listRuns().pendingModel 必须回到 null',
    );
    const doneRunEvent = [...events].reverse().find(
      (evt) => evt.type === 'run.updated' && evt.run.id === per2.runId && evt.run.status === 'done',
    );
    assert.ok(doneRunEvent && doneRunEvent.type === 'run.updated');
    if (doneRunEvent && doneRunEvent.type === 'run.updated') {
      assert.equal(doneRunEvent.run.pendingModel, null);
    }
  } finally {
    storage.close();
    ctx.cleanup();
  }
});
