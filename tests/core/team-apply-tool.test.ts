import assert from 'node:assert/strict';
import { afterAll, test } from 'vitest';
import { CollaborationLibrary } from '../../src/core/collaboration-library.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { AgentProfileStore } from '../../src/core/subagent/agent-profile-store.js';
import { builtinSubagentProfiles } from '../../src/core/subagent/subagent-service.js';
import { TeamService } from '../../src/core/team-service.js';
import { createToolExecutor, type ToolServiceDeps } from '../../src/core/tools/index.js';
import type { UserQuestion } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

const ctx = (sessionId: string) => ({ sessionId, turnId: 'turn-apply', callId: 'call-apply' });

function setupApplyHarness(askUserQuestions?: ToolServiceDeps['askUserQuestions']) {
  const isolate = createIsolatedTestContext('jiushililu-apply-tool-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: isolate.dataDir,
    workspaceRoots: [isolate.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const library = new CollaborationLibrary(
    storage,
    new AgentProfileStore({ dataDir: isolate.dataDir }),
    builtinSubagentProfiles(),
  );
  const service = new TeamService({ storage, clock, collaboration: library });
  const executor = createToolExecutor({
    service: {
      storage,
      requestAndAuditApproval: async () => {
        throw new Error('team apply 不应走写文件审批通道');
      },
      recordFileChange: (c) => c,
      ...(askUserQuestions ? { askUserQuestions } : {}),
    },
    team: service,
    clock,
  });
  return {
    isolate,
    clock,
    storage,
    library,
    service,
    executor,
    cleanup: () => {
      storage.close();
      isolate.cleanup();
    },
  };
}

test('team(action:apply) 走真工具执行器：协调员新建并更新持久队伍，确认卡含对象与差异且 CAS 递增', async () => {
  const asked: Array<{ header?: string; question: string; preview?: string }> = [];
  const h = setupApplyHarness(async ({ questions }) => {
    const q: UserQuestion = questions[0]!;
    asked.push({
      header: q.header,
      question: q.question,
      preview: q.options[0]?.preview,
    });
    return { answers: { [q.question]: '确认保存' }, cancelled: false };
  });
  try {
    const project = h.storage.createProject({ name: 'Apply项目', rootPath: h.isolate.workspaceDir });
    const coordinator = h.storage.createSession({
      title: '协调会话',
      workspaceRoot: h.isolate.workspaceDir,
      projectId: project.id,
    });
    const team = h.service.createTeam({ coordinatorSessionId: coordinator.id, title: '持久研发队' });
    await h.service.addMember({
      teamId: team.id,
      name: 'worker',
      brief: '待命',
      role: 'executor',
      duty: '代码实现',
    });

    // 前提校准：提交前库里 0 支持久队伍
    assert.equal(h.storage.listTeamTemplates(true).length, 0);

    const created = (await h.executor.executeTool(
      'team',
      { action: 'apply', scope: 'project' },
      ctx(coordinator.id),
    )) as { ok: boolean; applied: boolean; id: string; revision: number };

    assert.equal(created.ok, true);
    assert.equal(created.applied, true);
    assert.equal(created.revision, 1);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.header, '保存持久团队');
    assert.match(asked[0]!.question, /持久研发队/);
    assert.match(asked[0]!.preview ?? '', /worker（执行员 · 代码实现）/);
    assert.match(asked[0]!.preview ?? '', /项目限定/);

    const savedRow = h.storage.getTeamTemplate(created.id)!;
    assert.equal(savedRow.name, '持久研发队');
    assert.equal(savedRow.revision, 1);
    assert.deepEqual(savedRow.scope, { kind: 'projects', projectIds: [project.id] });

    // 第二次：再拉一个成员，用 preview 拿到的修订号更新同一支持久队伍
    await h.service.addMember({
      teamId: team.id,
      name: 'reviewer',
      brief: '待命',
      role: 'verifier',
      duty: '独立审查',
    });
    const updated = (await h.executor.executeTool(
      'team',
      {
        action: 'apply',
        template_id: created.id,
        expected_revision: created.revision,
        title: '持久研发队V2',
      },
      ctx(coordinator.id),
    )) as { ok: boolean; applied: boolean; id: string; revision: number };

    assert.equal(updated.ok, true);
    assert.equal(updated.applied, true);
    assert.equal(updated.id, created.id);
    assert.equal(updated.revision, 2);
    assert.equal(asked.length, 2);
    assert.match(asked[1]!.preview ?? '', /队名：持久研发队 → 持久研发队V2/);
    assert.match(asked[1]!.preview ?? '', /新增席位：reviewer/);
    assert.equal(h.storage.getTeamTemplate(created.id)!.members.length, 2);
  } finally {
    h.cleanup();
  }
});

test('team(action:apply) 拒签/取消/自由文本/无确认通道/非协调员/并发 CAS 冲突全部护住且库零误改', async () => {
  let mode: 'cancel' | 'reject' | 'custom' | 'concurrent' = 'cancel';
  let askCount = 0;
  let concurrentTargetId: string | null = null;
  const hRef: { current?: ReturnType<typeof setupApplyHarness> } = {};

  const h = setupApplyHarness(async ({ questions }) => {
    askCount += 1;
    const q = questions[0]!;
    if (mode === 'cancel') return { answers: {}, cancelled: true };
    if (mode === 'reject') return { answers: { [q.question]: '取消保存' }, cancelled: false };
    if (mode === 'custom') return { answers: { [q.question]: '我想想再说' }, cancelled: false };
    if (concurrentTargetId && hRef.current) {
      // 模拟另一窗口抢先改掉同一支队伍并升级到第 2 版
      hRef.current.library.saveTeam({
        id: concurrentTargetId,
        expectedRevision: 1,
        name: '他窗抢先修改版',
        members: [],
      });
    }
    return { answers: { [q.question]: '确认保存' }, cancelled: false };
  });
  hRef.current = h;

  try {
    const coordinator = h.storage.createSession({ title: '主协调', workspaceRoot: h.isolate.workspaceDir });
    const team = h.service.createTeam({ coordinatorSessionId: coordinator.id, title: '安全试队' });
    const execMember = await h.service.addMember({
      teamId: team.id, name: 'dev', brief: '待命', role: 'executor', enableSubagent: true,
    });
    const verifier = await h.service.addMember({
      teamId: team.id, name: 'auditor', brief: '待命', role: 'verifier',
    });

    // 先建一支第 1 版队伍，供后续成对对比「修改前后库一字节没变」
    const baseRoster = h.library.saveTeam({ name: '基准队', members: [] });
    concurrentTargetId = baseRoster.id;
    const beforeSnapshot = JSON.stringify(h.storage.listTeamTemplates(true));

    // 1. 用户点取消（前提校准：确认卡确实被调 1 次）
    mode = 'cancel';
    const cancelRes = (await h.executor.executeTool(
      'team',
      { action: 'apply', template_id: baseRoster.id, expected_revision: 1, title: '改名尝试' },
      ctx(coordinator.id),
    )) as { ok: boolean; applied: boolean; cancelled?: boolean };
    assert.equal(askCount, 1);
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.applied, false);
    assert.equal(cancelRes.cancelled, true);
    assert.equal(JSON.stringify(h.storage.listTeamTemplates(true)), beforeSnapshot);

    // 2. 用户点「取消保存」
    mode = 'reject';
    const rejectRes = (await h.executor.executeTool(
      'team',
      { action: 'apply', template_id: baseRoster.id, expected_revision: 1, title: '改名尝试' },
      ctx(coordinator.id),
    )) as { ok: boolean; applied: boolean };
    assert.equal(askCount, 2);
    assert.equal(rejectRes.applied, false);
    assert.equal(JSON.stringify(h.storage.listTeamTemplates(true)), beforeSnapshot);

    // 3. 用户点「其他」填非确认文字
    mode = 'custom';
    const customRes = (await h.executor.executeTool(
      'team',
      { action: 'apply', template_id: baseRoster.id, expected_revision: 1, title: '改名尝试' },
      ctx(coordinator.id),
    )) as { ok: boolean; applied: boolean };
    assert.equal(askCount, 3);
    assert.equal(customRes.applied, false);
    assert.equal(JSON.stringify(h.storage.listTeamTemplates(true)), beforeSnapshot);

    // 4. 非协调员硬拒：确认卡 0 次弹出、库不动（executeTool 封装成工具错误载荷）
    const asksBeforeRole = askCount;
    const execDenied = (await h.executor.executeTool(
      'team',
      { action: 'apply', title: '越权保存' },
      ctx(execMember.sessionId),
    )) as { ok: boolean; code?: string; detail?: string; message?: string };
    assert.equal(execDenied.ok, false);
    assert.equal(execDenied.code, 'UNSUPPORTED');
    assert.equal(execDenied.detail, 'team_apply_coordinator_only');
    assert.match(execDenied.message ?? '', /只有协调员/);

    const verifierDenied = (await h.executor.executeTool(
      'team',
      { action: 'apply', title: '越权保存' },
      ctx(verifier.sessionId),
    )) as { ok: boolean; code?: string; detail?: string; message?: string };
    assert.equal(verifierDenied.ok, false);
    assert.equal(verifierDenied.code, 'UNSUPPORTED');
    assert.equal(verifierDenied.detail, 'team_tool_not_allowed_for_role');
    assert.match(verifierDenied.message ?? '', /没有 team 工具的权限/);

    assert.equal(askCount, asksBeforeRole, '非协调员调用绝不允许弹出确认卡');
    assert.equal(JSON.stringify(h.storage.listTeamTemplates(true)), beforeSnapshot);

    // 5. 等待确认期间另一窗口抢先保存 → 点确认后存储 CAS 拒写，他窗内容完好保留
    mode = 'concurrent';
    const conflictRes = (await h.executor.executeTool(
      'team',
      { action: 'apply', template_id: baseRoster.id, expected_revision: 1, title: '本窗覆盖尝试' },
      ctx(coordinator.id),
    )) as { ok: boolean; code?: string; detail?: string; message?: string };
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.detail, 'team_revision_conflict');
    assert.match(conflictRes.message ?? '', /已被改动|刚刚被其他窗口改动/);
    assert.equal(h.storage.getTeamTemplate(baseRoster.id)!.name, '他窗抢先修改版');
    assert.equal(h.storage.getTeamTemplate(baseRoster.id)!.revision, 2);
  } finally {
    h.cleanup();
  }
});

test('team(action:apply) 缺少确认通道时只返回草案、绝不写库（独立可执行通道边界）', async () => {
  const h = setupApplyHarness(undefined);
  try {
    const coordinator = h.storage.createSession({ title: '无卡宿主', workspaceRoot: h.isolate.workspaceDir });
    const team = h.service.createTeam({ coordinatorSessionId: coordinator.id, title: '草案队' });
    await h.service.addMember({ teamId: team.id, name: 'writer', brief: '待命', role: 'executor' });

    assert.equal(h.storage.listTeamTemplates(true).length, 0);
    const res = (await h.executor.executeTool(
      'team',
      { action: 'apply' },
      ctx(coordinator.id),
    )) as { ok: boolean; applied: boolean; reason?: string; draft?: { name: string } };

    assert.equal(res.ok, false);
    assert.equal(res.applied, false);
    assert.equal(res.reason, 'confirmation_unavailable');
    assert.equal(res.draft?.name, '草案队');
    assert.equal(h.storage.listTeamTemplates(true).length, 0, '无确认通道绝不允许写入持久库');
  } finally {
    h.cleanup();
  }
});

test('team(action:apply) 拒绝侧边子会话越权，并在项目会话更新全局队伍时保持 global 作用域', async () => {
  let askCount = 0;
  const h = setupApplyHarness(async ({ questions }) => {
    askCount += 1;
    const q = questions[0]!;
    return { answers: { [q.question]: '确认保存' }, cancelled: false };
  });
  try {
    const project = h.storage.createProject({ name: 'Scope项目', rootPath: h.isolate.workspaceDir });
    const coordinator = h.storage.createSession({
      title: '主协调',
      workspaceRoot: h.isolate.workspaceDir,
      projectId: project.id,
    });
    const sideSession = h.storage.createSession({
      kind: 'side',
      parentSessionId: coordinator.id,
      title: '侧边分身',
      workspaceRoot: h.isolate.workspaceDir,
      projectId: project.id,
    });
    const globalRoster = h.library.saveTeam({
      name: '全局研发队',
      scope: { kind: 'global' },
      members: [],
    });
    const beforeSnapshot = JSON.stringify(h.storage.listTeamTemplates(true));

    // 1. 侧边会话调用 apply 被主会话门禁直接拦截，确认卡 0 次弹出
    const sideDenied = (await h.executor.executeTool(
      'team',
      { action: 'apply', template_id: globalRoster.id, expected_revision: 1, title: '侧边篡改' },
      ctx(sideSession.id),
    )) as { ok: boolean; code?: string; message?: string };
    assert.equal(sideDenied.ok, false);
    assert.equal(sideDenied.code, 'VALIDATION_ERROR');
    assert.match(sideDenied.message ?? '', /有效的主会话/);
    assert.equal(askCount, 0);
    assert.equal(JSON.stringify(h.storage.listTeamTemplates(true)), beforeSnapshot);

    // 2. 项目关联的协调会话里组装团队并更新已有的全局队伍（未显式传 scope）→ 必须保留 global
    const team = h.service.createTeam({ coordinatorSessionId: coordinator.id, title: '全局研发队' });
    await h.service.addMember({ teamId: team.id, name: 'dev', brief: '待命', role: 'executor' });

    const updated = (await h.executor.executeTool(
      'team',
      {
        action: 'apply',
        template_id: globalRoster.id,
        expected_revision: 1,
        title: '全局研发队V2',
      },
      ctx(coordinator.id),
    )) as { ok: boolean; applied: boolean; revision: number };

    assert.equal(updated.ok, true);
    assert.equal(updated.applied, true);
    assert.equal(updated.revision, 2);
    assert.equal(askCount, 1);
    const savedAfter = h.storage.getTeamTemplate(globalRoster.id)!;
    assert.deepEqual(savedAfter.scope, { kind: 'global' }, '未显式指定 scope 时不得静默缩窄为当前项目');
    assert.equal(savedAfter.members.length, 1);

    // 3. 项目级专员保存为 global 队伍必须在弹确认卡之前被预检拦下（0 次弹卡）
    const scopedProfile = h.library.saveProfile({
      slug: 'proj-only-worker',
      name: '项目专员',
      description: '仅限 Scope项目',
      systemPrompt: '项目专用',
      scope: 'project',
      workspaceRoot: h.isolate.workspaceDir,
      assetScope: { kind: 'projects', projectIds: [project.id] },
      enableWrite: false,
      enableMcp: false,
      workspaceMode: 'inherit',
      autoMatch: false,
    });
    await h.service.addMember({
      teamId: team.id,
      name: 'proj-helper',
      brief: '待命',
      role: 'executor',
      profileId: scopedProfile.assetId,
    });
    const asksBeforeScopeErr = askCount;
    const beforeScopeSnapshot = JSON.stringify(h.storage.listTeamTemplates(true));
    const scopeDenied = (await h.executor.executeTool(
      'team',
      { action: 'apply', scope: 'global', title: '越界全局队' },
      ctx(coordinator.id),
    )) as { ok: boolean; code?: string; message?: string };
    assert.equal(scopeDenied.ok, false);
    assert.equal(scopeDenied.code, 'VALIDATION_ERROR');
    assert.match(scopeDenied.message ?? '', /生效范围不能覆盖/);
    assert.equal(askCount, asksBeforeScopeErr, '范围预检必须在弹确认卡之前拦住');
    assert.equal(JSON.stringify(h.storage.listTeamTemplates(true)), beforeScopeSnapshot);
  } finally {
    h.cleanup();
  }
});
