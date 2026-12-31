import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { CollaborationLibrary } from '../../src/core/collaboration-library.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { AgentProfileStore } from '../../src/core/subagent/agent-profile-store.js';
import { builtinSubagentProfiles, SubagentService } from '../../src/core/subagent/subagent-service.js';
import { TeamService } from '../../src/core/team-service.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import type { JsonValue, OrchestratorPhase, Session, UserQuestionRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => disposeWin32HandleWorker());

const draft = {
  slug: 'release-reader', name: '发布核对专员', description: '核对发布记录',
  systemPrompt: '先核对记录。\n再报告可验证的结论。',
};
const create = (action: 'preview' | 'apply', fields = {}) => ({ action, operation: 'create', draft: { ...draft, ...fields } });

function setup({ confirmation = true } = {}) {
  const isolate = createIsolatedTestContext('jsll-tool-profile-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: isolate.dataDir, workspaceRoots: [isolate.workspaceDir], requireTestMarker: true, clock });
  const denyFileApproval = async () => { throw new Error('档案写入必须用问答卡'); };
  const host = new SessionService({ storage, clock, processId: 'proc_subagent_apply', approvalPort: { requestApproval: denyFileApproval } });
  const profileStore = new AgentProfileStore({ dataDir: isolate.dataDir, clock });
  const collaboration = new CollaborationLibrary(storage, profileStore, builtinSubagentProfiles());
  const subagent = new SubagentService({ storage, profileStore, collaboration, clock });
  const team = new TeamService({ storage, clock, collaboration });
  const turns = new Map<string, string>();
  const state = { phase: null as OrchestratorPhase | null, disabled: false, asked: 0 };
  const executor = createToolExecutor({
    subagent, team,
    omitTools: () => state.disabled ? ['subagent'] : [],
    service: {
      storage,
      requestAndAuditApproval: denyFileApproval,
      recordFileChange: (change) => change,
      orchestration: { phase: () => state.phase, handoff: () => false },
      askUserQuestions: confirmation ? (input) => {
        state.asked += 1;
        return host.askUserQuestions(input);
      } : undefined,
    },
  });
  const project = storage.createProject({ name: '发布项目', rootPath: isolate.workspaceDir });
  const main = storage.createSession({ title: '发布主会话', projectId: project.id, workspaceRoot: project.rootPath, permissionMode: 'full' });
  const execute = (args: unknown, session: Session = main, signal?: AbortSignal): Promise<JsonValue> => {
    let turnId = turns.get(session.id);
    if (!turnId) {
      turnId = storage.createTurn({ id: `turn_${session.id}`, sessionId: session.id, providerId: 'p', modelId: 'm' }).id;
      turns.set(session.id, turnId);
    }
    return executor.executeTool('subagent', args, { sessionId: session.id, turnId, callId: 'call_subagent_apply', signal });
  };
  const question = async (session = main): Promise<UserQuestionRequest> => {
    await expect.poll(() => host.listPendingQuestions(session.id).length).toBe(1);
    const request = host.listPendingQuestions(session.id)[0]!;
    assert.equal(request.turnId, turns.get(session.id));
    assert.equal(request.questions[0]!.choiceOnly, true);
    return request;
  };
  const respond = (request: UserQuestionRequest, answer: string | null) => {
    host.submitUserQuestion({
      sessionId: request.sessionId, requestId: request.id, cancelled: answer === null,
      answers: answer === null ? {} : { [request.questions[0]!.question]: answer },
    });
  };
  const actions = (session = main) => {
    const schema = executor.getSchemas({ sessionId: session.id }).find((item) => item.name === 'subagent');
    return (schema?.parameters.properties as { action?: { enum: string[] } } | undefined)?.action?.enum;
  };
  return {
    isolate, storage, profileStore, host, project, main, state, team, execute, question, respond, actions,
    subagentSeed: () => subagent.saveProfile({ ...draft, scope: 'project', workspaceRoot: project.rootPath, enableWrite: false }),
    projectProfilePath: path.join(project.rootPath, '.jiushililu', 'agents', `${draft.slug}.md`),
    cleanup() {
      for (const sessionId of turns.keys()) {
        for (const request of host.listPendingQuestions(sessionId)) respond(request, null);
      }
      storage.close();
      isolate.cleanup();
    },
  };
}

type ToolResult = {
  ok: boolean; id: string; revision: string; detail: string | null; applied: boolean; reason: string;
  profile: Record<string, unknown>; profiles: Array<Record<string, unknown>>;
  changes: Array<{ field: string; before: unknown; after: unknown }>; warnings: string[];
};

test('真实工具与宿主确认完成项目档案的创建、详情、更新和删除', async () => {
  const h = setup();
  try {
    assert.equal(h.storage.getStorageMeta().schemaVersion, 22);
    assert.deepEqual(h.storage.listCollaborationProfiles(), []);
    assert.ok(h.actions()?.includes('apply'));
    const preview = await h.execute(create('preview')) as ToolResult;
    expect(preview).toMatchObject({ ok: true, sourceScope: 'project', scope: { kind: 'projects', projectIds: [h.project.id] } });
    expect(preview.changes).toContainEqual(expect.objectContaining({ field: 'enableWrite', before: null, after: false }));
    assert.equal(h.state.asked, 0);
    assert.equal(fs.existsSync(path.join(h.project.rootPath, '.jiushililu')), false);
    assert.deepEqual(h.storage.listCollaborationProfiles(), []);

    const creating = h.execute(create('apply'));
    const createRequest = await h.question();
    assert.equal(fs.existsSync(h.projectProfilePath), false);
    assert.deepEqual(h.storage.listCollaborationProfiles(), []);
    assert.match(createRequest.questions[0]!.options[0]!.preview!, /生效范围：仅本项目/);
    h.respond(createRequest, '确认保存');
    const created = await creating as ToolResult;
    expect(created).toMatchObject({ ok: true, applied: true });
    assert.match(created.revision, /^[a-f0-9]{64}$/);
    assert.match(fs.readFileSync(h.projectProfilePath, 'utf8'), /先核对记录。\n再报告可验证的结论。/);
    assert.equal(h.storage.listCollaborationProfiles()[0]!.id, created.id);

    const listed = await h.execute({ action: 'list' }) as ToolResult;
    assert.deepEqual(listed.profiles.find((profile) => profile.id === created.id), {
      id: created.id, slug: draft.slug, name: draft.name, scope: 'project', description: draft.description,
      tags: [], enableWrite: false, enableMcp: false, workspaceMode: 'inherit', modelId: null,
    });
    for (const id of [created.id, draft.slug]) {
      const details = await h.execute({ action: 'get', id_or_slug: id }) as ToolResult;
      expect(details).toMatchObject({
        ok: true, id: created.id, revision: created.revision,
        profile: { systemPrompt: draft.systemPrompt, scope: 'project', assetScope: { kind: 'projects', projectIds: [h.project.id] } },
      });
    }
    expect(await h.execute({ action: 'get', id_or_slug: 'missing' })).toMatchObject({ ok: false, detail: 'subagent_profile_not_found', message: expect.stringMatching(/list/) });

    const update = { operation: 'update', draft: { id_or_slug: created.id, enableWrite: true, enableMcp: true, name: '发布核对专员 V2' } };
    const changes = await h.execute({ action: 'preview', ...update }) as ToolResult;
    assert.equal(changes.revision, created.revision);
    expect(changes.changes).toContainEqual(expect.objectContaining({ field: 'enableWrite', before: false, after: true }));
    assert.equal(changes.warnings.length, 2);
    const beforeUpdate = fs.readFileSync(h.projectProfilePath, 'utf8');
    const noRevision = await h.execute({ action: 'apply', ...update });
    expect(noRevision).toMatchObject({ ok: false, detail: 'subagent_revision_required' });
    assert.equal(h.state.asked, 1);
    assert.equal(fs.readFileSync(h.projectProfilePath, 'utf8'), beforeUpdate);

    const updating = h.execute({ action: 'apply', ...update, expected_revision: changes.revision });
    const updateRequest = await h.question();
    assert.match(updateRequest.questions[0]!.options[0]!.preview!, /写入权限：关闭 → 开启/);
    assert.match(updateRequest.questions[0]!.options[0]!.preview!, /外部工具（MCP）：关闭 → 开启/);
    assert.equal(fs.readFileSync(h.projectProfilePath, 'utf8'), beforeUpdate);
    h.respond(updateRequest, '确认保存');
    const updated = await updating as ToolResult;
    expect(updated).toMatchObject({ ok: true, applied: true, id: created.id, profile: { enableWrite: true, enableMcp: true, systemPrompt: draft.systemPrompt } });
    assert.notEqual(updated.revision, created.revision);
    const updatedBytes = fs.readFileSync(h.projectProfilePath, 'utf8');
    assert.match(updatedBytes, /name: "发布核对专员 V2"/);
    assert.match(updatedBytes, /enableWrite: true/);
    assert.match(updatedBytes, /enableMcp: true/);

    const deletion = { operation: 'delete', draft: { id_or_slug: created.id, expected_revision: updated.revision } };
    expect(await h.execute({ action: 'preview', ...deletion })).toMatchObject({ ok: true, id: created.id, revision: updated.revision });
    assert.equal(fs.existsSync(h.projectProfilePath), true);
    const deleting = h.execute({ action: 'apply', ...deletion });
    const deletionRequest = await h.question();
    assert.equal(fs.existsSync(h.projectProfilePath), true);
    h.respond(deletionRequest, '确认删除');
    expect(await deleting).toMatchObject({ ok: true, applied: true, deleted: true, id: created.id, profile: null });
    assert.equal(fs.existsSync(h.projectProfilePath), false);
    assert.deepEqual(h.storage.listCollaborationProfiles(), []);
  } finally {
    h.cleanup();
  }
});

test('预检检查旧文件、重复名称、保留标识、严格字段及路径，冷目录不补索引', async () => {
  const h = setup();
  try {
    const legacy = h.profileStore.saveProfile({ ...draft, scope: 'project', workspaceRoot: h.project.rootPath });
    const original = fs.readFileSync(legacy.filePath, 'utf8');
    assert.deepEqual(h.storage.listCollaborationProfiles(), []);
    for (const [patch, detail] of [
      [{}, 'subagent_profile_conflict'],
      [{ slug: 'unused-slug' }, 'subagent_profile_conflict'],
      [{ slug: 'code-reviewer', name: '未使用名称' }, 'subagent_profile_conflict'],
      [{ slug: '../escape' }, null],
      [{ slug: 'nul' }, null],
      [{ workspaceRoot: h.isolate.rootDir }, null],
      [{ projectId: h.project.id }, null],
      [{ enableMcp: 'yes' }, null],
      [{ enableWrite: 1 }, null],
      [{ systemPrompt: 'API_KEY=synthetic-fixture-value' }, null],
    ] as const) {
      expect(await h.execute(create('preview', patch))).toMatchObject({ ok: false, detail });
    }
    assert.deepEqual(h.storage.listCollaborationProfiles(), [], '冲突预检不得补写旧档案索引');
    expect(await h.execute({ action: 'get', id_or_slug: legacy.slug })).toMatchObject({ ok: false });
    expect(await h.execute({ action: 'list' })).toMatchObject({ ok: true });
    assert.deepEqual(h.storage.listCollaborationProfiles(), []);
    assert.deepEqual(fs.readdirSync(path.dirname(legacy.filePath)), [`${draft.slug}.md`]);
    assert.equal(fs.readFileSync(legacy.filePath, 'utf8'), original);
    assert.equal(h.state.asked, 0);
  } finally {
    h.cleanup();
  }
});

test('拒签、关闭、终止和缺少确认通道均不写盘', async () => {
  const h = setup();
  try {
    for (const [answer, reason] of [['取消变更', 'rejected'], [null, 'cancelled']] as const) {
      const pending = h.execute(create('apply'));
      h.respond(await h.question(), answer);
      expect(await pending).toMatchObject({ ok: false, applied: false, reason });
      assert.deepEqual(h.storage.listCollaborationProfiles(), []);
      assert.equal(fs.existsSync(h.projectProfilePath), false);
    }
    const abort = new AbortController();
    const pending = h.execute(create('apply'), h.main, abort.signal);
    await h.question();
    abort.abort();
    expect(await pending).toMatchObject({ ok: false, applied: false, reason: 'cancelled' });
    assert.equal(h.state.asked, 3);
    assert.deepEqual(h.storage.listCollaborationProfiles(), []);
    assert.equal(fs.existsSync(h.projectProfilePath), false);
  } finally {
    h.cleanup();
  }
  const headless = setup({ confirmation: false });
  try {
    expect(await headless.execute(create('apply'))).toMatchObject({ ok: false, applied: false, reason: 'confirmation_unavailable' });
    assert.equal(headless.actions()?.includes('apply'), false);
    assert.deepEqual(headless.storage.listCollaborationProfiles(), []);
    assert.equal(fs.existsSync(headless.projectProfilePath), false);
  } finally {
    headless.cleanup();
  }
});

test('计划和只读档位在弹卡前及批准后拦截写入，放行档案读取', async () => {
  const h = setup();
  try {
    const team = h.team.createTeam({ coordinatorSessionId: h.main.id, title: '专员验证队' });
    h.storage.setWorkMode(h.main.id, 'plan');
    for (const mode of ['workMode', 'phase', 'permission', 'team'] as const) {
      if (mode === 'phase') h.state.phase = 'plan';
      if (mode === 'permission') h.storage.setPermissionMode(h.main.id, 'readOnly');
      if (mode === 'team') h.team.setTeamReadonly(team.id, true);
      assert.ok(h.actions()?.includes('get'));
      assert.equal(h.actions()?.includes('apply'), false);
      for (const args of [{ action: 'list' }, { action: 'get', id_or_slug: 'builtin:code-reviewer' }, create('preview')]) {
        expect(await h.execute(args)).toMatchObject({ ok: true });
      }
      expect(await h.execute(create('apply'))).toMatchObject({ ok: false });
      h.storage.setWorkMode(h.main.id, 'chat');
      h.state.phase = null;
      h.storage.setPermissionMode(h.main.id, 'full');
      h.team.setTeamReadonly(team.id, false);
    }
    assert.equal(h.state.asked, 0);
    assert.deepEqual(h.storage.listCollaborationProfiles(), []);
    assert.equal(fs.existsSync(h.projectProfilePath), false);

    const switches = [
      (enable: boolean) => h.storage.setWorkMode(h.main.id, enable ? 'plan' : 'chat'),
      (enable: boolean) => { h.state.phase = enable ? 'plan' : null; },
      (enable: boolean) => h.storage.setPermissionMode(h.main.id, enable ? 'readOnly' : 'full'),
      (enable: boolean) => h.team.setTeamReadonly(team.id, enable),
    ];
    for (const setBlocked of switches) {
      const pending = h.execute(create('apply'));
      const request = await h.question();
      setBlocked(true);
      h.respond(request, '确认保存');
      expect(await pending).toMatchObject({ ok: false, detail: 'subagent_profile_write_blocked' });
      assert.deepEqual(h.storage.listCollaborationProfiles(), []);
      assert.equal(fs.existsSync(h.projectProfilePath), false);
      setBlocked(false);
    }
    assert.equal(h.state.asked, switches.length);
  } finally {
    h.cleanup();
  }
});

test('批准后校验正文、索引权限与目标占用，旧批准不覆盖并发赢家', async () => {
  const h = setup();
  try {
    const base = h.subagentSeed();
    const initial = await h.execute({ action: 'get', id_or_slug: base.assetId }) as ToolResult;
    const update = { action: 'apply', operation: 'update', draft: { id_or_slug: base.assetId, expected_revision: initial.revision, name: '等待批准的改名' } };
    const pending = h.execute(update);
    const request = await h.question();
    const disk = fs.readFileSync(base.filePath, 'utf8');
    const revised = disk.replace('先核对记录', '先检查证据');
    const stat = fs.statSync(base.filePath);
    fs.writeFileSync(base.filePath, revised, 'utf8');
    fs.utimesSync(base.filePath, stat.atime, stat.mtime);
    h.respond(request, '确认保存');
    expect(await pending).toMatchObject({ ok: false, detail: 'subagent_revision_conflict' });
    assert.equal(fs.readFileSync(base.filePath, 'utf8'), revised);
    const current = await h.execute({ action: 'get', id_or_slug: base.assetId }) as ToolResult;
    assert.notEqual(current.revision, initial.revision);
    expect(await h.execute(update)).toMatchObject({ ok: false, detail: 'subagent_revision_conflict' });
    assert.equal(h.state.asked, 1);

    const deleting = h.execute({ action: 'apply', operation: 'delete', draft: { id_or_slug: base.assetId, expected_revision: current.revision } });
    const deleteRequest = await h.question();
    const [metadata] = h.storage.listCollaborationProfiles();
    h.storage.saveCollaborationProfile({ ...metadata!, tags: ['另窗更新'] });
    h.respond(deleteRequest, '确认删除');
    expect(await deleting).toMatchObject({ ok: false, detail: 'subagent_revision_conflict' });
    assert.equal(fs.readFileSync(base.filePath, 'utf8'), revised);
    assert.deepEqual(h.storage.listCollaborationProfiles()[0]?.tags, ['另窗更新']);

    const creating = h.execute(create('apply', { slug: 'arrival', name: '新专员' }));
    const createRequest = await h.question();
    const occupied = h.profileStore.saveProfile({ ...draft, slug: 'arrival', name: '另窗专员', scope: 'project', workspaceRoot: h.project.rootPath });
    const occupiedBytes = fs.readFileSync(occupied.filePath, 'utf8');
    h.respond(createRequest, '确认保存');
    expect(await creating).toMatchObject({ ok: false, detail: 'subagent_profile_conflict' });
    assert.equal(fs.readFileSync(occupied.filePath, 'utf8'), occupiedBytes);
    assert.equal(h.storage.listCollaborationProfiles().length, 1);
  } finally {
    h.cleanup();
  }
});

test('主会话、当前项目和真实路径共同约束管理入口，内置档案不能删除', async () => {
  const h = setup();
  try {
    const base = h.subagentSeed();
    const outside = path.join(h.isolate.rootDir, 'second-project');
    fs.mkdirSync(outside);
    const other = h.storage.createProject({ name: '另一项目', rootPath: outside });
    const otherMain = h.storage.createSession({ projectId: other.id, workspaceRoot: other.rootPath });
    const detachedMain = h.storage.createSession({ workspaceRoot: other.rootPath });
    const mismatchedMain = h.storage.createSession({ projectId: h.project.id, workspaceRoot: other.rootPath });
    const side = h.storage.createSession({ kind: 'side', parentSessionId: h.main.id, workspaceRoot: h.main.workspaceRoot });
    const deletePreview = (id: string) => ({ action: 'preview', operation: 'delete', draft: { id_or_slug: id } });
    const before = fs.readFileSync(base.filePath, 'utf8');
    expect(await h.execute(deletePreview(base.assetId!), h.main)).toMatchObject({ ok: true });
    expect(await h.execute(deletePreview(base.assetId!), otherMain)).toMatchObject({ ok: false, detail: 'subagent_profile_not_found' });
    expect(await h.execute(deletePreview(base.assetId!), mismatchedMain)).toMatchObject({ ok: false, detail: 'subagent_profile_scope_denied' });
    expect(await h.execute(create('apply', { scope: 'project' }), detachedMain)).toMatchObject({ ok: false, detail: 'subagent_profile_scope_denied' });
    expect(await h.execute(create('apply'), side)).toMatchObject({ ok: false, detail: 'subagent_main_only' });
    expect(await h.execute(deletePreview('builtin:code-reviewer'))).toMatchObject({ ok: false, detail: 'subagent_profile_readonly' });
    expect(await h.execute({ action: 'get', id_or_slug: 'builtin:code-reviewer' })).toMatchObject({ ok: true });

    const redirectedDir = path.join(other.rootPath, '.jiushililu');
    fs.symlinkSync(path.dirname(path.dirname(base.filePath)), redirectedDir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await h.execute(create('preview', { slug: 'escape' }), otherMain)).toMatchObject({ ok: false, message: expect.stringMatching(/不能使用链接/) });
    expect(await h.execute(create('apply', { slug: 'escape' }), otherMain)).toMatchObject({ ok: false });
    assert.equal(h.state.asked, 0);
    assert.deepEqual(fs.readdirSync(path.dirname(base.filePath)), [`${draft.slug}.md`]);
    assert.equal(fs.readFileSync(base.filePath, 'utf8'), before);
    assert.equal(h.storage.listCollaborationProfiles().length, 1);
  } finally {
    h.cleanup();
  }
});
