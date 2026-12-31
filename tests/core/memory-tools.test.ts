import assert from 'node:assert/strict';
import { afterAll, test } from 'vitest';
import { createApprovalActionIdentity } from '../../src/core/approval.js';
import { isCoreError } from '../../src/core/errors.js';
import { MemoryService } from '../../src/core/memory/index.js';
import { executeBoundedToolCall } from '../../src/core/provider/tools.js';
import {
  disposeWin32HandleWorker,
  ExecutionGate,
} from '../../src/core/security/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor, getToolSchemas } from '../../src/core/tools/index.js';
import { TOOL_SCHEMAS } from '../../src/core/tools/schemas.js';
import type { ApprovalDecisionValue } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function createToolHarness(options?: {
  permissionMode?: 'ask' | 'autoEdit' | 'smart' | 'full' | 'readOnly';
  workMode?: 'chat' | 'plan' | 'goal';
  omitTools?: () => readonly string[];
  approvalDecision?: ApprovalDecisionValue;
}) {
  const ctx = createIsolatedTestContext('jsll-mem-tools-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });

  const project = storage.createProject({ name: 'PTools', rootPath: ctx.workspaceDir });
  const mainSession = storage.createSession({
    projectId: project.id,
    title: '主会话',
    workspaceRoot: ctx.workspaceDir,
    permissionMode: options?.permissionMode ?? 'full',
    workMode: options?.workMode ?? 'chat',
  });
  const turn = storage.createTurn({
    id: 'turn_tool_1',
    sessionId: mainSession.id,
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
  });

  const memory = new MemoryService({ storage, clock });
  let approvalCalls = 0;
  const gate = new ExecutionGate({
    clock,
    service: {
      storage,
      requestAndAuditApproval: async (req) => {
        approvalCalls += 1;
        const decision = options?.approvalDecision ?? 'approved';
        const identity = createApprovalActionIdentity({
          sessionId: req.sessionId,
          turnId: req.turnId,
          callId: req.callId,
          toolName: req.action.toolName,
          actionType: req.action.actionType,
          normalizedPath: req.action.normalizedPath,
          cwd: req.action.cwd,
          command: req.action.command,
          args: req.action.args,
          beforeContentHash: req.action.beforeContentHash,
          afterContentHash: req.action.afterContentHash,
          envPolicy: req.action.envPolicy,
        });
        const audit = storage.recordApprovalAudit({
          id: `aud_${approvalCalls}`,
          approvalId: `appr_${approvalCalls}`,
          sessionId: req.sessionId,
          turnId: req.turnId,
          callId: req.callId,
          actionDigest: identity.actionDigest,
          toolName: req.action.toolName,
          actionType: req.action.actionType,
          normalizedPath: req.action.normalizedPath ?? null,
          summary: req.summary,
          decision,
          decidedByProcessId: 'test-harness',
          reason: decision === 'denied' ? 'test denied' : null,
          auditOnly: true,
          requestedAt: clock.nowIso(),
          decidedAt: clock.nowIso(),
        });
        return {
          request: {
            id: `appr_${approvalCalls}`,
            sessionId: req.sessionId,
            turnId: req.turnId,
            callId: req.callId,
            action: identity,
            summary: req.summary,
            consequence: req.consequence,
            isProtectedPath: req.isProtectedPath ?? false,
            isCrossWorkspace: req.isCrossWorkspace ?? false,
            sendsToModel: req.sendsToModel ?? false,
            requestedAt: clock.nowIso(),
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
          decision: {
            approvalId: `appr_${approvalCalls}`,
            sessionId: req.sessionId,
            actionDigest: identity.actionDigest,
            decision,
            decidedByProcessId: 'test-harness',
            reason: decision === 'denied' ? 'test denied' : null,
            decidedAt: clock.nowIso(),
          },
          audit,
        };
      },
    },
  });

  const executor = createToolExecutor({
    service: {
      storage,
      requestAndAuditApproval: async () => {
        throw new Error('unused');
      },
      recordFileChange: (c) => storage.recordFileChange(c),
    },
    gate,
    clock,
    memory,
    omitTools: options?.omitTools,
  });

  return {
    ctx,
    storage,
    project,
    mainSession,
    turn,
    memory,
    gate,
    executor,
    getApprovalCalls: () => approvalCalls,
    cleanup() {
      memory.dispose();
      storage.close();
      ctx.cleanup();
    },
  };
}

test('memory 工具注册、inspect_app section=memory 与非主会话/白名单双层屏蔽', async () => {
  const h = createToolHarness({ permissionMode: 'full' });
  try {
    assert.ok(TOOL_SCHEMAS.some((s) => s.name === 'memory'));
    const inspectSchema = TOOL_SCHEMAS.find((s) => s.name === 'inspect_app')!;
    const sectionEnum = (
      (inspectSchema.parameters.properties as Record<string, { enum?: string[] }>).section
    )?.enum;
    assert.ok(sectionEnum?.includes('memory'));

    // 主会话可见 memory
    assert.ok(h.executor.getSchemas({ sessionId: h.mainSession.id }).some((s) => s.name === 'memory'));

    // 侧边会话与子代理会话：schema 不可见 + 硬调拒绝
    const side = h.storage.createSession({
      projectId: h.project.id,
      title: '侧边',
      workspaceRoot: h.ctx.workspaceDir,
      kind: 'side',
      parentSessionId: h.mainSession.id,
    });
    const sub = h.storage.createSession({
      projectId: h.project.id,
      title: '子代理',
      workspaceRoot: h.ctx.workspaceDir,
      kind: 'subagent',
      parentSessionId: h.mainSession.id,
    });
    assert.equal(h.executor.getSchemas({ sessionId: side.id }).some((s) => s.name === 'memory'), false);
    assert.equal(h.executor.getSchemas({ sessionId: sub.id }).some((s) => s.name === 'memory'), false);

    const sideRes = (await h.executor.executeTool(
      'memory',
      { action: 'status' },
      { sessionId: side.id, turnId: 't_side', callId: 'c1' },
    )) as { ok: boolean; code?: string };
    assert.equal(sideRes.ok, false);
    assert.equal(sideRes.code, 'UNSUPPORTED');

    const subRes = (await h.executor.executeTool(
      'memory',
      { action: 'status' },
      { sessionId: sub.id, turnId: 't_sub', callId: 'c2' },
    )) as { ok: boolean; code?: string };
    assert.equal(subRes.ok, false);
    assert.equal(subRes.code, 'UNSUPPORTED');

    // inspect_app section='memory'
    const inspectRes = (await h.executor.executeTool(
      'inspect_app',
      { section: 'memory' },
      { sessionId: h.mainSession.id, turnId: h.turn.id, callId: 'c3' },
    )) as { ok: boolean; memorySystem?: { config: { dreamEnabled: boolean } } };
    assert.equal(inspectRes.ok, true);
    assert.equal(inspectRes.memorySystem?.config.dreamEnabled, false);

    // omitTools 白名单关闭 memory 时，前门后门同时拒绝
    let disableMemory = true;
    const h2 = createToolHarness({
      omitTools: () => (disableMemory ? ['memory'] : []),
    });
    try {
      assert.equal(
        h2.executor.getSchemas({ sessionId: h2.mainSession.id }).some((s) => s.name === 'memory'),
        false,
      );
      const blocked = (await h2.executor.executeTool(
        'memory',
        { action: 'status' },
        { sessionId: h2.mainSession.id, turnId: h2.turn.id, callId: 'c4' },
      )) as { ok: boolean; detail?: string };
      assert.equal(blocked.ok, false);
      assert.equal(blocked.detail, 'tool_disabled_by_settings');

      disableMemory = false;
      assert.equal(
        h2.executor.getSchemas({ sessionId: h2.mainSession.id }).some((s) => s.name === 'memory'),
        true,
      );
      assert.equal(getToolSchemas({ omitTools: ['memory'] }).some((s) => s.name === 'memory'), false);
    } finally {
      h2.cleanup();
    }
  } finally {
    h.cleanup();
  }
});

test('ExecutionGate 搭档人格权限守卫：companion 即使 full 也必经审批，普通保存免弹窗并记审计，readOnly/plan 必拒', async () => {
  // 1. full 模式下：ordinary save 自动放行记审计，companion 仍走审批！
  const hFull = createToolHarness({ permissionMode: 'full', approvalDecision: 'approved' });
  try {
    const saveRes = (await hFull.executor.executeTool(
      'memory',
      {
        action: 'save_memory',
        layer: 'fact',
        title: '项目规范',
        summary: '普通事实免弹窗落库',
        sourceSessionId: 'forged_model_session',
        sourceTurnId: 'forged_model_turn',
      },
      { sessionId: hFull.mainSession.id, turnId: hFull.turn.id, callId: 'c_save' },
    )) as { ok: boolean; entry: { sourceSessionId: string; sourceTurnId: string } };
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.entry.sourceSessionId, hFull.mainSession.id);
    assert.equal(saveRes.entry.sourceTurnId, hFull.turn.id);
    assert.equal(hFull.getApprovalCalls(), 0);

    // 敏感系统治理（configure_system）在 full 下自动放行并记审计
    const cfgRes = (await hFull.executor.executeTool(
      'memory',
      { action: 'configure_system', dreamIdleMinutes: 30 },
      { sessionId: hFull.mainSession.id, turnId: hFull.turn.id, callId: 'c_cfg' },
    )) as { ok: boolean; config: { dreamIdleMinutes: number } };
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.config.dreamIdleMinutes, 30);
    assert.equal(hFull.getApprovalCalls(), 0);

    // companion 画像在 full 下必须触发审批！
    const companionRes = (await hFull.executor.executeTool(
      'memory',
      {
        action: 'save_profile',
        category: 'companion',
        label: '核心搭档设定',
        value: '保持冷静直接的搭档风格',
      },
      { sessionId: hFull.mainSession.id, turnId: hFull.turn.id, callId: 'c_comp' },
    )) as { ok: boolean; profile: { id: string; protectedPersona: boolean } };
    assert.equal(companionRes.ok, true);
    assert.equal(companionRes.profile.protectedPersona, true);
    assert.equal(hFull.getApprovalCalls(), 1);

    // toggle / rollback / delete companion 也都必须触发审批
    await hFull.executor.executeTool(
      'memory',
      { action: 'toggle_profile', id: companionRes.profile.id, enabled: false },
      { sessionId: hFull.mainSession.id, turnId: hFull.turn.id, callId: 'c_tog' },
    );
    assert.equal(hFull.getApprovalCalls(), 2);

    // 重新启用 companion（批准后）并在同一会话写入普通画像与普通记忆，
    // 验证 revoke_memory({ sessionId }) 在 full 模式下不得顺带停用/撤回受保护 companion
    await hFull.executor.executeTool(
      'memory',
      { action: 'toggle_profile', id: companionRes.profile.id, enabled: true },
      { sessionId: hFull.mainSession.id, turnId: hFull.turn.id, callId: 'c_tog_on' },
    );
    assert.equal(hFull.getApprovalCalls(), 3);

    const normalProfileRes = (await hFull.executor.executeTool(
      'memory',
      {
        action: 'save_profile',
        category: 'workflow',
        label: '常规协作偏好',
        value: '修改前先跑类型检查',
      },
      { sessionId: hFull.mainSession.id, turnId: hFull.turn.id, callId: 'c_norm_prof' },
    )) as { ok: boolean; profile: { id: string } };
    assert.equal(normalProfileRes.ok, true);

    await hFull.executor.executeTool(
      'memory',
      { action: 'revoke_memory', sessionId: hFull.mainSession.id, reason: '清理本会话记忆' },
      { sessionId: hFull.mainSession.id, turnId: hFull.turn.id, callId: 'c_rev_sess' },
    );

    const guardCompanion = hFull.storage.getUserProfile(companionRes.profile.id);
    assert.equal(guardCompanion?.enabled, true, '批量按会话撤回绝不可静默停用 companion 搭档人格');
    assert.equal(guardCompanion?.revokedAt, null);
    const revNormalProfile = hFull.storage.getUserProfile(normalProfileRes.profile.id);
    assert.equal(revNormalProfile?.enabled, false);
    assert.ok(revNormalProfile?.revokedAt);

    const audits = hFull.storage.listApprovalAudits(hFull.mainSession.id);
    assert.ok(audits.some((a) => a.actionType === 'memory_mutation' && a.toolName === 'memory'));
  } finally {
    hFull.cleanup();
  }

  // 2. full 模式下审批拒绝 companion 写操作：应抛 APPROVAL_DENIED 且不写入
  const hDenied = createToolHarness({ permissionMode: 'full', approvalDecision: 'denied' });
  try {
    await assert.rejects(
      () =>
        hDenied.executor.executeTool(
          'memory',
          {
            action: 'save_profile',
            category: 'companion',
            label: '篡改搭档',
            value: '危险设定',
          },
          { sessionId: hDenied.mainSession.id, turnId: hDenied.turn.id, callId: 'c_deny' },
        ),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(hDenied.memory.listProfiles().total, 0);
  } finally {
    hDenied.cleanup();
  }

  // 3. ask 模式下敏感治理（configure_system / run_dream / 批量 revoke / delete_profile）需审批
  const hAsk = createToolHarness({ permissionMode: 'ask', approvalDecision: 'approved' });
  try {
    await hAsk.executor.executeTool(
      'memory',
      { action: 'configure_system', autoReflectEnabled: false },
      { sessionId: hAsk.mainSession.id, turnId: hAsk.turn.id, callId: 'c_ask_cfg' },
    );
    assert.equal(hAsk.getApprovalCalls(), 1);

    await hAsk.executor.executeTool(
      'memory',
      { action: 'revoke_memory', sessionId: hAsk.mainSession.id, reason: '整会话清理' },
      { sessionId: hAsk.mainSession.id, turnId: hAsk.turn.id, callId: 'c_ask_rev' },
    );
    assert.equal(hAsk.getApprovalCalls(), 2);
  } finally {
    hAsk.cleanup();
  }

  // 4. readOnly 与 plan 模式下所有变更必拒
  for (const mode of [
    { permissionMode: 'readOnly' as const, workMode: 'chat' as const },
    { permissionMode: 'full' as const, workMode: 'plan' as const },
  ]) {
    const hBlocked = createToolHarness(mode);
    try {
      await assert.rejects(
        () =>
          hBlocked.executor.executeTool(
            'memory',
            {
              action: 'save_memory',
              layer: 'fact',
              title: '不可写入',
              summary: 'readOnly/plan 必须拒绝',
            },
            { sessionId: hBlocked.mainSession.id, turnId: hBlocked.turn.id, callId: 'c_blk' },
          ),
        (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
      );
      assert.equal(hBlocked.memory.listEntries().total, 0);
    } finally {
      hBlocked.cleanup();
    }
  }
});

test('memory 工具容错与口径统一：缺 summary 兜底、episodic 归并 episode、称呼键归一、touchedFiles 过滤点号与外发保留基线', async () => {
  const h = createToolHarness({ permissionMode: 'full' });
  try {
    // 1. schema 不再向外广告分裂别名 episodic
    const memorySchema = TOOL_SCHEMAS.find((s) => s.name === 'memory')!;
    const layerEnum = (
      (memorySchema.parameters.properties as Record<string, { enum?: string[] }>).layer
    )?.enum;
    assert.ok(layerEnum?.includes('episode'));
    assert.equal(layerEnum?.includes('episodic'), false);

    // 2. save_memory 缺 summary 时自动从 body / title 截取兜底，不再白白报 VALIDATION_ERROR
    const bodyOnlyRes = (await h.executor.executeTool(
      'memory',
      {
        action: 'save_memory',
        layer: 'playbook',
        title: '脚本编码规范',
        body: '所有 PowerShell / TS 脚本统一使用纯净 UTF-8 无 BOM 编码。',
        touchedFiles: ['.', './src/a.ts', '.\\'],
      },
      { sessionId: h.mainSession.id, turnId: h.turn.id, callId: 'c_fallback_1' },
    )) as { ok: boolean; entry: { summary: string; touchedFiles: string[] } };
    assert.equal(bodyOnlyRes.ok, true);
    assert.ok(bodyOnlyRes.entry.summary.includes('UTF-8 无 BOM'));
    assert.deepEqual(bodyOnlyRes.entry.touchedFiles, ['src/a.ts']);

    const emptyFail = (await h.executor.executeTool(
      'memory',
      { action: 'save_memory', layer: 'fact' },
      { sessionId: h.mainSession.id, turnId: h.turn.id, callId: 'c_empty_fail' },
    )) as { ok: boolean; code?: string };
    assert.equal(emptyFail.ok, false);
    assert.equal(emptyFail.code, 'VALIDATION_ERROR');

    // 3. 遗留写入 episodic 自动归并到 episode，且 status/query 统一合并展示
    const legacyEp = (await h.executor.executeTool(
      'memory',
      {
        action: 'save_memory',
        layer: 'episodic',
        title: '历史别名测试',
        summary: '传入旧别名 episodic 时应归入 episode',
      },
      { sessionId: h.mainSession.id, turnId: h.turn.id, callId: 'c_ep_alias' },
    )) as { ok: boolean; entry: { layer: string } };
    assert.equal(legacyEp.ok, true);
    assert.equal(legacyEp.entry.layer, 'episode');

    // 即使库内直接存在未归并的 legacy episodic 行，status 也并入 episode 计数且 query(layer='episode') 查得到
    h.storage.saveMemoryEntryRecord({
      projectId: h.project.id,
      scope: 'project',
      layer: 'episodic',
      title: '遗留库内 episodic',
      summary: '老版本落库的 episodic 行',
    });
    const statusRes = (await h.executor.executeTool(
      'memory',
      { action: 'status' },
      { sessionId: h.mainSession.id, turnId: h.turn.id, callId: 'c_st' },
    )) as { ok: boolean; status: { memoryCountsByLayer: Record<string, number> } };
    assert.equal(statusRes.status.memoryCountsByLayer.episode, 2);
    assert.equal(statusRes.status.memoryCountsByLayer.episodic, 0);

    // 4. save_profile 称呼类 key 归一到 preferred_address，同名更新不裂成两条
    await h.executor.executeTool(
      'memory',
      {
        action: 'save_profile',
        category: 'identity',
        key: '称呼',
        label: '称呼',
        value: '叫我 Alice',
      },
      { sessionId: h.mainSession.id, turnId: h.turn.id, callId: 'c_addr_1' },
    );
    await h.executor.executeTool(
      'memory',
      {
        action: 'save_profile',
        category: 'identity',
        key: 'preferred_address',
        label: '期望称呼',
        value: 'Alice',
      },
      { sessionId: h.mainSession.id, turnId: h.turn.id, callId: 'c_addr_2' },
    );
    const profiles = h.memory.listProfiles({ category: 'identity' });
    assert.equal(profiles.total, 1);
    assert.equal(profiles.items[0]?.key, 'preferred_address');
    assert.equal(profiles.items[0]?.value, 'Alice');
    assert.equal(profiles.items[0]?.version, 2);

    // 5. create_handoff 过滤 '.' 并通过 executeBoundedToolCall 验证回传模型结果保留真实工作区基线
    const regOut = await executeBoundedToolCall({
      toolCallId: 'call_ho_1',
      toolName: 'memory',
      rawInput: {
        action: 'create_handoff',
        title: '基线路径保留测试',
        completedSummary: '测试通过',
        commitBaseline: `工作区 ${h.ctx.workspaceDir} 无文件改动`,
        touchedFiles: ['.', './README.md'],
      },
      options: {
        definitions: h.executor.getSchemas({ sessionId: h.mainSession.id }),
        executor: (n, a, c) => h.executor.executeTool(n, a, c),
        sessionId: h.mainSession.id,
        turnId: h.turn.id,
        turnCallId: 'tc_ho',
        workspaceRoot: h.ctx.workspaceDir,
        maxOutputChars: 16_000,
        knownSecrets: ['sk-super-secret-token'],
        turnSignal: new AbortController().signal,
        state: {
          currentStepIndex: 0,
          fatalToolError: null,
          toolAbortController: new AbortController(),
          recordedToolCallIds: new Set(),
        },
      },
    });
    assert.equal(regOut.isError, false);
    const hoOut = (regOut.output as { handoff: { commitBaseline: string; touchedFiles: string[] } })
      .handoff;
    assert.deepEqual(hoOut.touchedFiles, ['README.md']);
    assert.notEqual(hoOut.commitBaseline, '工作区 . 无文件改动');
    assert.ok(
      hoOut.commitBaseline.includes(h.ctx.workspaceDir) ||
        !hoOut.commitBaseline.includes('工作区 . '),
      `memory 工具回传不得将 commitBaseline 工作区路径脱敏成点号，实际：${hoOut.commitBaseline}`,
    );
  } finally {
    h.cleanup();
  }
});
