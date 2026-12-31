import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CollaborationLibrary } from '../../src/core/collaboration-library.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { AgentProfileStore } from '../../src/core/subagent/agent-profile-store.js';
import { builtinSubagentProfiles } from '../../src/core/subagent/subagent-service.js';
import { TeamService } from '../../src/core/team-service.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

/**
 * 队内临时席位 → 子智能体（升格）。
 *
 * 为什么单独成文件：这条链路横跨「团队服务派生草稿 → 协作库写档案 → 存储层回填席位引用」，
 * 三个模块各有一段，放在谁的文件里都名不正。整链从 TeamService 的真实入口出发，
 * 不走内部私有方法，也不 mock 掉协作库。
 */
test('临时席位升格：草稿按职责派生、落地后席位改为引用新档案、不可重复升格', async () => {
  const ctx = createIsolatedTestContext('jiushililu-promote-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, requireTestMarker: true, clock });
  try {
    const library = new CollaborationLibrary(storage, new AgentProfileStore({ dataDir: ctx.dataDir }), builtinSubagentProfiles());
    // 不接运行器：升格链路与轮次无关，接了反而要处理唤醒。
    const service = new TeamService({ storage, clock, collaboration: library });

    const project = storage.createProject({ name: '甲项目', rootPath: ctx.workspaceDir });
    const coordinator = storage.createSession({
      title: '协调会话',
      workspaceRoot: ctx.workspaceDir,
      projectId: project.id,
    });
    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '升格队' });

    const member = await service.addMember({
      teamId: team.id,
      name: '审查代理人',
      brief: '待命',
      role: 'executor',
      duty: '负责代码审查与边界核查',
    });

    const draft = service.buildMemberPromoteDraft(member.id);

    // 名字与职责：中文名补「专员」后缀，职责沿用席位上的分工。
    assert.equal(draft.name, '审查代理人专员');
    assert.equal(draft.description, '负责代码审查与边界核查');
    assert.equal(draft.memberId, member.id);
    assert.equal(draft.teamId, team.id);

    // 作用域跟随成员实际在跑的项目，不是跟着召唤者的口头声明。
    assert.equal(draft.scope, 'project');
    assert.equal(draft.workspaceRoot, project.rootPath);

    // slug 必须能过档案规范，且按职责命中内置种子（「审查」→ code-reviewer）。
    assert.match(draft.slug, /^[a-z0-9][a-z0-9_-]{0,63}$/);
    assert.ok(draft.slug.startsWith('code-reviewer'), `按职责派生 slug，实际 ${draft.slug}`);

    // 默认不自动派活：刚沉淀的专员不该在普通对话里被悄悄点名。
    assert.equal(draft.autoMatch, false);
    assert.equal(draft.enableWrite, member.enableWrite);
    assert.ok(draft.systemPrompt.includes('职责'));

    const result = service.promoteMemberToProfile(draft);

    // 档案真的写进去了，且能按当前项目解析到——不是只返回了个对象。
    assert.ok(result.profile.assetId);
    const resolved = library.resolveProfile(result.profile.assetId!, project.id);
    assert.equal(resolved.name, draft.name);

    // 席位必须回填引用：不回填的话，下次按名单复用还是找不到这个人。
    assert.equal(result.member.profileId, result.profile.assetId);
    assert.equal(storage.getTeamMember(member.id)?.profileId, result.profile.assetId);

    // 反对易：已经引用档案的席位再派生一次必须被拒（否则会重复沉淀同一批人）。
    assert.throws(() => service.buildMemberPromoteDraft(member.id), /已经在引用专员档案/);
    assert.throws(() => service.promoteMemberToProfile(draft), /已经在引用专员档案/);

    // 另一个人同名职责：slug 必须让路，不能撞已有档案。
    const second = await service.addMember({
      teamId: team.id,
      name: '第二个审查者',
      brief: '待命',
      role: 'executor',
      duty: '负责代码审查',
    });
    const secondDraft = service.buildMemberPromoteDraft(second.id);
    assert.notEqual(secondDraft.slug, draft.slug, '同名职责的第二个专员必须拿到不冲突的 slug');
    assert.ok(secondDraft.slug.startsWith('code-reviewer-'), `应加数字后缀，实际 ${secondDraft.slug}`);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('没有项目归属的席位升格为全局级，且不写死项目根', async () => {
  const ctx = createIsolatedTestContext('jiushililu-promote-global-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, requireTestMarker: true, clock });
  try {
    const library = new CollaborationLibrary(storage, new AgentProfileStore({ dataDir: ctx.dataDir }), builtinSubagentProfiles());
    const service = new TeamService({ storage, clock, collaboration: library });

    const coordinator = storage.createSession({ title: '无项目会话', workspaceRoot: ctx.workspaceDir });
    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '全局队' });
    const member = await service.addMember({
      teamId: team.id,
      name: '通用助手',
      brief: '待命',
      role: 'executor',
    });

    const draft = service.buildMemberPromoteDraft(member.id);
    assert.equal(draft.scope, 'global');
    assert.equal(draft.workspaceRoot, null);
    // 没有命中内置职责时给的是通用基线，不能凭空冒充某个内置专员。
    assert.equal(draft.slug.startsWith('team-member'), true, `实际 ${draft.slug}`);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});
test('升格回写已保存名单：同名临时席位改为引用新档案，别人的席位与归档队不动', async () => {
  const ctx = createIsolatedTestContext('jiushililu-promote-relink-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, requireTestMarker: true, clock });
  try {
    const library = new CollaborationLibrary(storage, new AgentProfileStore({ dataDir: ctx.dataDir }), builtinSubagentProfiles());
    const service = new TeamService({ storage, clock, collaboration: library });
    const coordinator = storage.createSession({ title: '协调会话', workspaceRoot: ctx.workspaceDir });
    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '回写队' });

    const seat = (name: string, profileId: string | null = null) => ({
      name, role: 'executor' as const, modelId: null, profileId,
      enableWrite: false, enableMcp: false, enableSubagent: false,
      workspaceMode: 'inherit' as const, brief: null,
    });

    // 两份已保存名单都含同名临时席位；另有一份只含别人，用来证明不是「见谁都改」。
    const rosterA = library.saveTeam({ name: '名单甲', members: [seat('审查代理人'), seat('旁观者')] });
    const rosterB = library.saveTeam({ name: '名单乙', members: [seat('审查代理人')] });
    const rosterOther = library.saveTeam({ name: '名单丙', members: [seat('旁观者')] });
    // 已经指向别的档案的同名席位不许被覆盖——那是用户自己的选择。
    const existingProfile = library.saveProfile({
      slug: 'someone-else', name: '别人', description: '已有档案', systemPrompt: '你是别人。',
      scope: 'global',
    });
    const rosterBound = library.saveTeam({
      name: '名单丁',
      members: [seat('审查代理人', existingProfile.assetId ?? existingProfile.slug)],
    });
    const archived = library.saveTeam({ name: '名单戊', members: [seat('审查代理人')] });
    storage.archiveTeamTemplate(archived.id);

    const member = await service.addMember({
      teamId: team.id, name: '审查代理人', brief: '待命', role: 'executor', duty: '负责代码审查',
    });
    const draft = service.buildMemberPromoteDraft(member.id);
    const result = service.promoteMemberToProfile(draft);
    const assetId = result.profile.assetId!;

    // 成对：该改的两份都改了，且改的正是那个同名席位。
    for (const id of [rosterA.id, rosterB.id]) {
      const seats = storage.getTeamTemplate(id)!.members;
      assert.equal(seats.find((s) => s.name === '审查代理人')?.profileId, assetId, `${id} 的同名席位应回填`);
    }
    // 存储层把「没有档案」规范化成 undefined（saveTeam 里 profileId ?? null 落库后读回为缺省），
    // 所以这里断言「没有引用」而不是死抠 null。
    assert.ok(
      !storage.getTeamTemplate(rosterA.id)!.members.find((s) => s.name === '旁观者')?.profileId,
      '同一份名单里别人的席位不许被动',
    );
    // 不该改的三份一个都没动。
    assert.ok(!storage.getTeamTemplate(rosterOther.id)!.members[0]?.profileId);
    assert.equal(
      storage.getTeamTemplate(rosterBound.id)!.members[0]?.profileId,
      existingProfile.assetId ?? existingProfile.slug,
      '已绑定别的档案的同名席位不许被覆盖',
    );
    assert.ok(!storage.getTeamTemplate(archived.id)!.members[0]?.profileId, '归档名单不参与回写');

    // 修订号必须递增：在途编辑器要能看见这次名单变化。
    assert.equal(storage.getTeamTemplate(rosterA.id)!.revision, (rosterA.revision ?? 1) + 1);
    assert.equal(storage.getTeamTemplate(rosterOther.id)!.revision, rosterOther.revision ?? 1, '没改的名单版本不动');

    // 反查现在能查到它了——升格前这两份名单对它显示「未被引用」。
    const refs = library.teamsReferencing(assetId).map((item) => item.id);
    assert.ok(refs.includes(rosterA.id) && refs.includes(rosterB.id));
    assert.ok(!refs.includes(rosterOther.id));
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('跨范围升格：项目级成员升格遇到全局队同名临时席位时不报错，只回写同项目队伍', async () => {
  const ctx = createIsolatedTestContext('jiushililu-promote-cross-scope-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, requireTestMarker: true, clock });
  try {
    const library = new CollaborationLibrary(storage, new AgentProfileStore({ dataDir: ctx.dataDir }), builtinSubagentProfiles());
    const service = new TeamService({ storage, clock, collaboration: library });

    const project = storage.createProject({ name: '专属项目', rootPath: ctx.workspaceDir });
    const coordinator = storage.createSession({
      title: '项目协调',
      workspaceRoot: ctx.workspaceDir,
      projectId: project.id,
    });
    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '项目队' });

    const seat = (name: string) => ({
      name, role: 'executor' as const, modelId: null, profileId: null,
      enableWrite: false, enableMcp: false, enableSubagent: false,
      workspaceMode: 'inherit' as const, brief: null,
    });
    const globalRoster = library.saveTeam({
      name: '全局队',
      scope: { kind: 'global' },
      members: [seat('文档助手')],
    });
    const projectRoster = library.saveTeam({
      name: '项目队名单',
      scope: { kind: 'projects', projectIds: [project.id] },
      members: [seat('文档助手')],
    });

    const member = await service.addMember({
      teamId: team.id, name: '文档助手', brief: '待命', role: 'executor', duty: '撰写文档',
    });
    const draft = service.buildMemberPromoteDraft(member.id);
    assert.equal(draft.scope, 'project');

    const res = service.promoteMemberToProfile(draft);
    const assetId = res.profile.assetId!;

    // 项目队名单覆盖范围与项目专员匹配，应当成功回写；全局队不得报错也不能被回写。
    assert.equal(storage.getTeamTemplate(projectRoster.id)!.members[0]?.profileId, assetId);
    assert.ok(!storage.getTeamTemplate(globalRoster.id)!.members[0]?.profileId);
    assert.equal(storage.getTeamTemplate(globalRoster.id)!.revision, globalRoster.revision ?? 1);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});
