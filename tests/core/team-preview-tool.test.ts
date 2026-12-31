import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CollaborationLibrary } from '../../src/core/collaboration-library.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { AgentProfileStore } from '../../src/core/subagent/agent-profile-store.js';
import { builtinSubagentProfiles } from '../../src/core/subagent/subagent-service.js';
import { TeamService } from '../../src/core/team-service.js';
import { runTeamTool } from '../../src/core/tools/team-tools.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

/**
 * `team(action:'preview')` 的真入口验证。
 *
 * 为什么不用桩：`TeamService` 本身就 implements `TeamToolPorts`，所以
 * `runTeamTool({ ports: service }, …)` 走的正是宿主运行时的同一条链
 * （工具分发 → TeamService → CollaborationLibrary → SqliteStorage），一个替身都不需要。
 * 用桩测预览等于只测了「我把桩里的数据抄了一遍」。
 */
const ctx = (sessionId: string) => ({ sessionId, turnId: 'turn-1', callId: 'call-1' });

interface Preview {
  source: string;
  templateId: string | null;
  name: string;
  revision: number | null;
  members: Array<{ name: string; profileId?: string | null; duty?: string | null }>;
  gaps: string[];
  changes: string[];
}

const previewOf = (result: unknown): Preview =>
  (result as { preview: Preview }).preview;

test('preview 已保存队伍：报出成员与修订，识别失效档案，且持久库一行不动', async () => {
  const isolate = createIsolatedTestContext('jiushililu-preview-saved-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: isolate.dataDir, requireTestMarker: true, clock });
  try {
    const library = new CollaborationLibrary(
      storage,
      new AgentProfileStore({ dataDir: isolate.dataDir }),
      builtinSubagentProfiles(),
    );
    const service = new TeamService({ storage, clock, collaboration: library });
    const session = storage.createSession({ title: '主会话', workspaceRoot: isolate.workspaceDir });

    const profile = library.saveProfile({
      slug: 'preview-reviewer',
      name: '预览复核员',
      description: '复核',
      systemPrompt: '你是复核员。',
      scope: 'global',
    });
    const assetId = profile.assetId ?? profile.slug;
    const roster = library.saveTeam({
      name: '预览队',
      members: [
        {
          name: '复核席', role: 'verifier', modelId: null, profileId: assetId, duty: '独立复核',
          enableWrite: false, enableMcp: false, enableSubagent: false, workspaceMode: 'inherit', brief: null,
        },
      ],
    });

    // 前提校准：先证明库里确实有这条引用，否则「预览后没变化」可能只是压根没数据。
    assert.equal(storage.listTeamTemplates(true).length, 1);
    assert.equal(storage.getTeamTemplate(roster.id)?.members[0]?.profileId, assetId);
    const beforeTemplates = JSON.stringify(storage.listTeamTemplates(true));
    const beforeProfiles = JSON.stringify(storage.listCollaborationProfiles());

    const okResult = await runTeamTool(
      { ports: service },
      'team',
      { action: 'preview', template_id: roster.id },
      ctx(session.id),
    );
    const ok = previewOf(okResult);
    assert.equal(ok.source, 'saved');
    assert.equal(ok.templateId, roster.id);
    assert.equal(ok.name, '预览队');
    assert.equal(ok.revision, roster.revision ?? 1);
    assert.equal(ok.members[0]?.name, '复核席');
    assert.deepEqual(ok.gaps, [], '档案还在生效范围里时不该报缺项');

    // 档案被删掉之后，名单仍引用它——预览必须把这条缺项说出来，而不是等装配时才炸。
    library.deleteProfile({ slug: profile.slug, scope: profile.scope, assetId });
    const gapResult = await runTeamTool(
      { ports: service },
      'team',
      { action: 'preview', template_id: roster.id },
      ctx(session.id),
    );
    const gap = previewOf(gapResult);
    assert.equal(gap.gaps.length, 1);
    assert.match(gap.gaps[0]!, /复核席/);
    assert.match(gap.gaps[0]!, /不在当前项目的生效范围/);

    // 成对断言：预览是只读的——队伍定义（含修订号）一个字节都没变。
    assert.equal(JSON.stringify(storage.listTeamTemplates(true)), beforeTemplates);
    // 档案列表的变化来自上面那次显式删除，不是预览造成的：删完再预览一次仍不变。
    const afterDelete = JSON.stringify(storage.listCollaborationProfiles());
    await runTeamTool({ ports: service }, 'team', { action: 'preview', template_id: roster.id }, ctx(session.id));
    assert.equal(JSON.stringify(storage.listCollaborationProfiles()), afterDelete);
    assert.notEqual(afterDelete, beforeProfiles, '删除确实生效了，否则上一条断言是空跑');
  } finally {
    storage.close();
    isolate.cleanup();
  }
});

test('preview 当前运行并与已保存名单比对差异；队外无 template_id 与不存在 ID 都如实报错', async () => {
  const isolate = createIsolatedTestContext('jiushililu-preview-run-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({ dataDir: isolate.dataDir, requireTestMarker: true, clock });
  try {
    const library = new CollaborationLibrary(
      storage,
      new AgentProfileStore({ dataDir: isolate.dataDir }),
      builtinSubagentProfiles(),
    );
    const service = new TeamService({ storage, clock, collaboration: library });
    const coordinator = storage.createSession({ title: '协调会话', workspaceRoot: isolate.workspaceDir });

    const seat = (name: string, duty: string | null) => ({
      name, role: 'executor' as const, modelId: null, profileId: null, duty,
      enableWrite: false, enableMcp: false, enableSubagent: false,
      workspaceMode: 'inherit' as const, brief: null,
    });
    const roster = library.saveTeam({ name: '原始队', members: [seat('甲', '老职责'), seat('乙', null)] });

    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '运行中的队' });
    await service.addMember({ teamId: team.id, name: '甲', brief: '待命', role: 'executor', duty: '新职责' });
    await service.addMember({ teamId: team.id, name: '丙', brief: '待命', role: 'executor' });

    // 不给 template_id：只看当前运行，没有比对基准就不编造差异。
    const runOnly = previewOf(
      await runTeamTool({ ports: service }, 'team', { action: 'preview' }, ctx(coordinator.id)),
    );
    assert.equal(runOnly.source, 'run');
    assert.equal(runOnly.templateId, null);
    assert.deepEqual(runOnly.members.map((m) => m.name), ['甲', '丙']);
    assert.deepEqual(runOnly.changes, [], '没有已保存基准时不许凭空报差异');

    // 给了 template_id：逐项比对。
    const diff = previewOf(
      await runTeamTool(
        { ports: service },
        'team',
        { action: 'preview', template_id: roster.id },
        ctx(coordinator.id),
      ),
    );
    assert.equal(diff.source, 'run');
    assert.equal(diff.templateId, roster.id);
    assert.equal(diff.revision, roster.revision ?? 1);
    assert.ok(diff.changes.some((line) => line.includes('队名') && line.includes('运行中的队')));
    assert.ok(diff.changes.some((line) => line.includes('甲') && line.includes('老职责') && line.includes('新职责')));
    assert.ok(diff.changes.some((line) => line.includes('新增席位：丙')));
    assert.ok(diff.changes.some((line) => line.includes('移除席位：乙')));

    // 不存在的 ID：如实报错，不返回空预览假装成功。
    await assert.rejects(
      () => runTeamTool({ ports: service }, 'team', { action: 'preview', template_id: 'tpl_ghost' }, ctx(coordinator.id)),
      /没有找到这支已保存的队伍/,
    );

    // 队外、又不给 template_id：没有可预览对象，必须拒。
    const outsider = storage.createSession({ title: '队外会话', workspaceRoot: isolate.workspaceDir });
    await assert.rejects(
      () => runTeamTool({ ports: service }, 'team', { action: 'preview' }, ctx(outsider.id)),
      /需要 template_id/,
    );
    // 成对：同一个队外会话给出真实 ID 就能预览——证明上面的拒绝是「没有对象」而不是「队外一律禁止」。
    const outsiderOk = previewOf(
      await runTeamTool({ ports: service }, 'team', { action: 'preview', template_id: roster.id }, ctx(outsider.id)),
    );
    assert.equal(outsiderOk.source, 'saved');
    assert.deepEqual(outsiderOk.members.map((m) => m.name), ['甲', '乙']);

    // 非协调员执行员（即便是开了 enableSubagent）：不得借 list_saved/preview 越过角色限制读目录。
    const helper = await service.addMember({
      teamId: team.id, name: 'helper-exec', brief: '待命', role: 'executor', enableSubagent: true,
    });
    await assert.rejects(
      () => runTeamTool({ ports: service }, 'team', { action: 'list_saved' }, ctx(helper.sessionId)),
      /角色/,
    );
    await assert.rejects(
      () => runTeamTool({ ports: service }, 'team', { action: 'preview', template_id: roster.id }, ctx(helper.sessionId)),
      /角色/,
    );
    const monitor = await service.addMember({
      teamId: team.id, name: 'watcher', brief: '待命', role: 'monitor',
    });
    await assert.rejects(
      () => runTeamTool({ ports: service }, 'team', { action: 'preview', template_id: roster.id }, ctx(monitor.sessionId)),
      /没有 team 工具的权限/,
    );
  } finally {
    storage.close();
    isolate.cleanup();
  }
});
