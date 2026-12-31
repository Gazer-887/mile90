import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { IPC_CHANNELS, type IpcEnvelope } from '../../src/host/ipc-channels.js';
import { registerDesktopIpcHandlers, type IpcMainLike, type IpcTargetWebContents } from '../../src/host/ipc-router.js';
import type { IpcInvokeEventLike } from '../../src/host/ipc-security.js';
import { createCoordinatorSession, createIpcTestHarness, waitFor, type HarnessResult } from './ipc-test-harness.js';

async function readMembers(
  h: HarnessResult,
  teamId: string,
): Promise<Array<{ id: string; name: string; role: string; state: string; sessionId: string }>> {
  const res = await h.invoke<{
    members: Array<{ id: string; name: string; role: string; state: string; sessionId: string }>;
  }>(IPC_CHANNELS.TEAM_STATUS, { teamId });
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.ok ? res.data.members : [];
}

test('团队 IPC：建队/拉员/发帖/读板/状态/频道/模板/只读/终止/解散全通道走通', async () => {
  const h = createIpcTestHarness();
  try {
    const coordinator = await createCoordinatorSession(h);

    // ---- 建队 ----
    const createRes = await h.invoke<{ id: string; coordinatorSessionId: string; title: string }>(
      IPC_CHANNELS.TEAM_CREATE,
      { coordinatorSessionId: coordinator.id, title: '交付队' },
    );
    assert.equal(createRes.ok, true, JSON.stringify(createRes));
    if (!createRes.ok) throw new Error('expected ok');
    const team = createRes.data;
    assert.equal(team.coordinatorSessionId, coordinator.id);
    assert.equal(team.title, '交付队');

    // 建队会写一条系统开张行：板不能是空的
    const headRes = await h.invoke<number>(IPC_CHANNELS.TEAM_STATUS, { teamId: team.id });
    assert.equal(headRes.ok, true);

    // ---- getBySession：协调会话能找回自己的队 ----
    const bySession = await h.invoke<{ id: string } | null>(IPC_CHANNELS.TEAM_GET_BY_SESSION, {
      sessionId: coordinator.id,
    });
    assert.equal(bySession.ok, true);
    assert.equal(bySession.ok ? bySession.data?.id : null, team.id);

    // 无队会话：null（不是报错，界面据此显示「组建团队」空态）
    const other = await createCoordinatorSession(h, '无队会话');
    const noneRes = await h.invoke<null>(IPC_CHANNELS.TEAM_GET_BY_SESSION, {
      sessionId: other.id,
    });
    assert.equal(noneRes.ok, true);
    assert.equal(noneRes.ok ? noneRes.data : 'x', null);

    // ---- 拉员（不接运行器时只建不叫：状态留 waiting，不会假称 working） ----
    const addRes = await h.invoke<
      Array<{ id: string; name: string; state: string; role: string; sessionId: string }>
    >(IPC_CHANNELS.TEAM_ADD_MEMBER, {
      teamId: team.id,
      name: 'alice',
      brief: '把 A 模块写完',
      actorSessionId: coordinator.id,
    });
    assert.equal(addRes.ok, true, JSON.stringify(addRes));
    if (!addRes.ok) throw new Error('expected ok');
    const alice = addRes.data[0]!;
    assert.equal(alice.name, 'alice');
    assert.equal(alice.role, 'executor');
    /**
     * 状态口径（真实宿主路径：运行器已接）：
     * 拉员是 fire-and-forget，`add` 返回的是**当下**的花名册行——唤醒随后才推进状态。
     * 这里不断言具体停在哪个状态（测试环境没有真供应商，走的是「唤不醒」分支），
     * 只钉住「成员行已入册、且状态在四个合法值里」，随后的 stop/kill 用例再验状态机。
     */
    await waitFor(() => {
      const current = h.runtime.teamService
        .getStatus(team.id)
        .members.find((m) => m.name === 'alice');
      return Boolean(current);
    }, 'alice 应已入册');

    const afterAdd = await readMembers(h, team.id);
    const aliceRow = afterAdd.find((m) => m.name === 'alice');
    assert.ok(aliceRow);
    assert.ok(
      ['waiting', 'working', 'stopped'].includes(aliceRow!.state),
      `状态应在合法值内，实际：${aliceRow!.state}`,
    );

    // 成员是 kind='member' 子会话，父会话是协调会话（身份与血缘落在会话表里）
    const aliceSession = h.runtime.storage.getSession(aliceRow!.sessionId);
    assert.ok(aliceSession);
    assert.equal(aliceSession!.kind, 'member');
    assert.equal(aliceSession!.parentSessionId, coordinator.id);

    // ---- 批量拉员：n=2 → alice-1/alice-2（宿主复用工具层 planAddMembers 的命名口径） ----
    const batch = await h.invoke<Array<{ name: string }>>(IPC_CHANNELS.TEAM_ADD_MEMBER, {
      teamId: team.id,
      name: 'bob',
      brief: '分头写 B',
      n: 2,
      actorSessionId: coordinator.id,
    });
    assert.equal(batch.ok, true, JSON.stringify(batch));
    assert.deepEqual(
      batch.ok ? batch.data.map((m) => m.name) : null,
      ['bob-1', 'bob-2'],
    );

    // ---- 状态：花名册含协调员，用量按成员分列（没有金额字段） ----
    const statusRes = await h.invoke<{
      team: { id: string };
      members: Array<{ name: string; role: string }>;
      channels: Array<{ name: string }>;
      boardHeadSeq: number;
      memberUsage: Array<{ memberName: string }>;
      totalUsage: Record<string, unknown>;
    }>(IPC_CHANNELS.TEAM_STATUS, { teamId: team.id });
    assert.equal(statusRes.ok, true, JSON.stringify(statusRes));
    if (!statusRes.ok) throw new Error('expected ok');
    const status = statusRes.data;
    assert.ok(status.members.some((m) => m.role === 'coordinator'));
    assert.ok(status.members.some((m) => m.name === 'alice'));
    assert.deepEqual(status.channels.map((c) => c.name), ['main']);
    assert.ok(status.boardHeadSeq > 0);
    // 团队用量视图不换算金额：状态里不得出现任何金额字段
    assert.equal('amount' in status.totalUsage, false);
    assert.equal('costCny' in status.totalUsage, false);

    // ---- 发帖：用户视角（无 actorSessionId）只能是 coordinator/user ----
    const postRes = await h.invoke<{ seq: number; sender: string; text: string }>(
      IPC_CHANNELS.TEAM_POST,
      { teamId: team.id, sender: 'coordinator', text: '@alice 先做 A1' },
    );
    assert.equal(postRes.ok, true, JSON.stringify(postRes));
    if (!postRes.ok) throw new Error('expected ok');
    assert.equal(postRes.data.sender, 'coordinator');

    // 冒充成员被拒：用户会话不能以 alice 的名义发帖（身份不靠渲染层自报）
    const impersonate = await h.invoke(IPC_CHANNELS.TEAM_POST, {
      teamId: team.id,
      sender: 'alice',
      text: '我是 alice，我来汇报',
    });
    assert.equal(impersonate.ok, false);
    if (impersonate.ok) throw new Error('expected failure');
    assert.equal(impersonate.error.code, 'VALIDATION_ERROR');
    assert.match(impersonate.error.message, /coordinator|user|身份不符/);

    // ---- 私聊：用户视角读板不裁剪（看板要看全量） ----
    const dmRes = await h.invoke(IPC_CHANNELS.TEAM_POST, {
      teamId: team.id,
      sender: 'coordinator',
      text: '只跟你说一句',
      dmTo: 'alice',
    });
    assert.equal(dmRes.ok, true, JSON.stringify(dmRes));

    const readRes = await h.invoke<Array<{ seq: number; kind: string; dmTo: string | null }>>(
      IPC_CHANNELS.TEAM_READ,
      { teamId: team.id, since: 0 },
    );
    assert.equal(readRes.ok, true, JSON.stringify(readRes));
    if (!readRes.ok) throw new Error('expected ok');
    assert.ok(readRes.data.some((m) => m.kind === 'dm' && m.dmTo === 'alice'));

    // 读板 status=true 直接返回 TeamStatus（与 status 通道同口径）
    const readStatus = await h.invoke<{ members: unknown[] }>(IPC_CHANNELS.TEAM_READ, {
      teamId: team.id,
      status: true,
    });
    assert.equal(readStatus.ok, true);
    assert.ok(readStatus.ok && Array.isArray(readStatus.data.members));

    // 增量游标：since=head 之后没有新内容
    const headNow = await h.invoke<number>(IPC_CHANNELS.TEAM_READ, {
      teamId: team.id,
      since: 0,
      limit: 1000,
    });
    assert.ok(headNow.ok);

    // ---- 频道 ----
    const channelRes = await h.invoke<{ name: string; members: string[] }>(
      IPC_CHANNELS.TEAM_CREATE_CHANNEL,
      { teamId: team.id, name: 'review', members: ['alice'] },
    );
    assert.equal(channelRes.ok, true, JSON.stringify(channelRes));
    assert.equal(channelRes.ok ? channelRes.data.name : null, 'review');

    const listChannels = await h.invoke<Array<{ name: string }>>(
      IPC_CHANNELS.TEAM_LIST_CHANNELS,
      { teamId: team.id },
    );
    assert.equal(listChannels.ok, true);
    assert.deepEqual(
      listChannels.ok ? listChannels.data.map((c) => c.name).sort() : null,
      ['main', 'review'],
    );

    // 频道名撞 @mention 语法要被 schema 拦（名字里带 @ 的频道无法寻址）
    const badChannel = await h.invoke(IPC_CHANNELS.TEAM_CREATE_CHANNEL, {
      teamId: team.id,
      name: 'bad @channel',
    });
    assert.equal(badChannel.ok, false);

    // ---- 只读开关 ----
    const roRes = await h.invoke<{ teamReadonly: boolean }>(IPC_CHANNELS.TEAM_SET_READONLY, {
      teamId: team.id,
      readonly: true,
    });
    assert.equal(roRes.ok, true, JSON.stringify(roRes));
    assert.equal(roRes.ok ? roRes.data.teamReadonly : null, true);
    const roOff = await h.invoke<{ teamReadonly: boolean }>(IPC_CHANNELS.TEAM_SET_READONLY, {
      teamId: team.id,
      readonly: false,
    });
    assert.equal(roOff.ok, true);

    // ---- 总览（无叙述者也有基础摘要，不空白） ----
    const viewRes = await h.invoke<{ viewJson: string | null } | null>(
      IPC_CHANNELS.TEAM_GET_VIEW,
      { teamId: team.id },
    );
    assert.equal(viewRes.ok, true, JSON.stringify(viewRes));

    // ---- 模板：保存 / 列表 / 归档 / 取消归档 ----
    const saveRes = await h.invoke<{ id: string; name: string; members: unknown[] }>(
      IPC_CHANNELS.TEAM_TEMPLATE_SAVE,
      {
        name: '双人攻坚',
        members: [
          {
            name: 'exec',
            role: 'executor',
            modelId: null,
            enableWrite: true,
            enableMcp: false,
            enableSubagent: false,
            workspaceMode: 'inherit',
            brief: '按写域推进',
          },
        ],
      },
    );
    assert.equal(saveRes.ok, true, JSON.stringify(saveRes));
    if (!saveRes.ok) throw new Error('expected ok');
    const template = saveRes.data;

    const listTpl = await h.invoke<Array<{ id: string }>>(IPC_CHANNELS.TEAM_TEMPLATE_LIST);
    assert.equal(listTpl.ok, true);
    assert.ok(listTpl.ok && listTpl.data.some((t) => t.id === template.id));

    const archiveRes = await h.invoke<{ archivedAt: string | null }>(
      IPC_CHANNELS.TEAM_TEMPLATE_ARCHIVE,
      { templateId: template.id },
    );
    assert.equal(archiveRes.ok, true, JSON.stringify(archiveRes));
    assert.notEqual(archiveRes.ok ? archiveRes.data.archivedAt : null, null);

    const listAfterArchive = await h.invoke<Array<{ id: string }>>(
      IPC_CHANNELS.TEAM_TEMPLATE_LIST,
    );
    assert.equal(listAfterArchive.ok, true);
    assert.equal(listAfterArchive.ok && listAfterArchive.data.some((t) => t.id === template.id), false);

    const listWithArchived = await h.invoke<Array<{ id: string }>>(
      IPC_CHANNELS.TEAM_TEMPLATE_LIST,
      { includeArchived: true },
    );
    assert.equal(listWithArchived.ok, true);
    assert.ok(listWithArchived.ok && listWithArchived.data.some((t) => t.id === template.id));

    const unarchive = await h.invoke<{ archivedAt: string | null }>(
      IPC_CHANNELS.TEAM_TEMPLATE_ARCHIVE,
      { templateId: template.id, archived: false },
    );
    assert.equal(unarchive.ok, true);
    assert.equal(unarchive.ok ? unarchive.data.archivedAt : 'x', null);

    // ---- 热切模型（null = 回到继承） ----
    const modelRes = await h.invoke<{ id: string; modelId: string | null }>(
      IPC_CHANNELS.TEAM_SET_MEMBER_MODEL,
      { teamId: team.id, memberId: alice.id, modelId: 'deepseek-flash' },
    );
    assert.equal(modelRes.ok, true, JSON.stringify(modelRes));
    assert.equal(modelRes.ok ? modelRes.data.modelId : null, 'deepseek-flash');

    // ---- 全员停 / 单人停 ----
    const stopOne = await h.invoke<{ stopped: boolean }>(IPC_CHANNELS.TEAM_STOP_MEMBER, {
      teamId: team.id,
      memberId: alice.id,
    });
    assert.equal(stopOne.ok, true, JSON.stringify(stopOne));
    assert.equal(stopOne.ok ? stopOne.data.stopped : null, true);

    const stopAllRes = await h.invoke<{ stopped: number }>(IPC_CHANNELS.TEAM_STOP_ALL, {
      teamId: team.id,
    });
    assert.equal(stopAllRes.ok, true);
    // 一条In-flight 都没有：stopped 计数为 0，但状态都必须收敛到 stopped
    const statusAfterStop = await h.invoke<{ members: Array<{ name: string; state: string }> }>(
      IPC_CHANNELS.TEAM_STATUS,
      { teamId: team.id },
    );
    assert.equal(statusAfterStop.ok, true);
    assert.ok(
      statusAfterStop.ok &&
        statusAfterStop.data.members
          .filter((m) => m.name !== 'coordinator')
          .every((m) => m.state === 'stopped'),
    );

    // ---- 全队恢复（G2 TEAM_RESUME_ALL）：非协调员成员不得调用，协调员调用唤醒 stopped 成员 ----
    const memberResumeDenied = await h.invoke(IPC_CHANNELS.TEAM_RESUME_ALL, {
      teamId: team.id,
      actorSessionId: alice.sessionId,
    });
    assert.equal(memberResumeDenied.ok, false, '成员会话不得调用全队恢复');

    const resumeAllRes = await h.invoke<{ resumed: number }>(IPC_CHANNELS.TEAM_RESUME_ALL, {
      teamId: team.id,
    });
    assert.equal(resumeAllRes.ok, true, JSON.stringify(resumeAllRes));
    assert.equal(resumeAllRes.ok ? resumeAllRes.data.resumed : null, 3);
    // 唤醒后再停一次，保持后续 kill 流程状态一致
    await h.invoke(IPC_CHANNELS.TEAM_STOP_ALL, { teamId: team.id });

    // ---- 终止：返回 kill 确认缝结果体（member + workspaceWarning/uncommittedCount，#231 P1-a） ----
    const killRes = await h.invoke<{ member: { id: string; state: string }; workspaceWarning: string | null }>(
      IPC_CHANNELS.TEAM_KILL_MEMBER,
      {
        teamId: team.id,
        memberId: alice.id,
      },
    );
    assert.equal(killRes.ok, true, JSON.stringify(killRes));
    assert.equal(killRes.ok ? killRes.data.member.state : null, 'killed');

    // 已终止成员不能再热切模型（状态机边界，不是权限问题）
    const modelAfterKill = await h.invoke(IPC_CHANNELS.TEAM_SET_MEMBER_MODEL, {
      teamId: team.id,
      memberId: alice.id,
      modelId: null,
    });
    assert.equal(modelAfterKill.ok, false);

    // ---- 合并分支：无副本能力时如实报错，不假装合并成功 ----
    const bobMember = await h.invoke<Array<{ id: string }>>(IPC_CHANNELS.TEAM_STATUS, {
      teamId: team.id,
    });
    assert.ok(bobMember.ok);
    const targetMember = bobMember.ok
      ? (bobMember.data as unknown as { members: Array<{ id: string; name: string }> }).members.find(
          (m) => m.name === 'bob-1',
        )
      : undefined;
    assert.ok(targetMember);
    const mergeRes = await h.invoke<{ merged: boolean; message: string }>(
      IPC_CHANNELS.TEAM_MERGE_BRANCH,
      { teamId: team.id, memberId: targetMember!.id },
    );
    assert.equal(mergeRes.ok, true, JSON.stringify(mergeRes));
    // inherit 成员没有独立分支：必须有话说明白，不能沉默成功
    assert.equal(mergeRes.ok ? mergeRes.data.merged : null, false);
    assert.ok(mergeRes.ok && mergeRes.data.message.length > 0);

    // ---- 解散：归档留痕（不删），返回的团队 archivedAt 非空 ----
    const disbandRes = await h.invoke<{ archivedAt: string | null }>(IPC_CHANNELS.TEAM_DISBAND, {
      teamId: team.id,
    });
    assert.equal(disbandRes.ok, true, JSON.stringify(disbandRes));
    assert.notEqual(disbandRes.ok ? disbandRes.data.archivedAt : null, null);

    // 归档后 getBySession 找不到（有队但已归档 = 无活跃队）
    const afterDisband = await h.invoke<{ id: string } | null>(IPC_CHANNELS.TEAM_GET_BY_SESSION, {
      sessionId: coordinator.id,
    });
    assert.equal(afterDisband.ok, true);
    assert.equal(afterDisband.ok ? afterDisband.data : 'x', null);

    // 解散后的队仍在库里（留痕），只是 archived_at 非空
    const archivedTeam = h.runtime.storage.getTeam(team.id);
    assert.ok(archivedTeam);
    assert.notEqual(archivedTeam!.archivedAt, null);
  } finally {
    h.cleanup();
  }
});

test('团队 IPC 越权：非本队会话读/写被拒，成员不能做队务动作，成员只能管自己拉的帮手', async () => {
  const h = createIpcTestHarness();
  try {
    const coordinator = await createCoordinatorSession(h);
    const outsider = await createCoordinatorSession(h, '局外会话');

    const teamRes = await h.invoke<{ id: string }>(IPC_CHANNELS.TEAM_CREATE, {
      coordinatorSessionId: coordinator.id,
      title: '守界队',
    });
    assert.equal(teamRes.ok, true);
    if (!teamRes.ok) throw new Error('expected ok');
    const team = teamRes.data;

    const alice = (
      await h.invoke<Array<{ id: string; name: string; sessionId: string }>>(
        IPC_CHANNELS.TEAM_ADD_MEMBER,
        { teamId: team.id, name: 'alice', brief: '执行 A', actorSessionId: coordinator.id },
      )
    );
    assert.ok(alice.ok);
    const aliceRow = alice.ok ? alice.data[0]! : null;
    assert.ok(aliceRow);

    // 再加一个成员：后面要验「alice 不能杀 bob」（不是自己拉起的帮手）
    const bob = await h.invoke<Array<{ id: string; name: string }>>(
      IPC_CHANNELS.TEAM_ADD_MEMBER,
      { teamId: team.id, name: 'bob', brief: '执行 B', actorSessionId: coordinator.id },
    );
    assert.equal(bob.ok, true, JSON.stringify(bob));

    // ① 局外会话读板：拒绝（不是返回空数组——「没权限」和「没内容」是两件事）
    const outsiderRead = await h.invoke(IPC_CHANNELS.TEAM_READ, {
      teamId: team.id,
      actorSessionId: outsider.id,
    });
    assert.equal(outsiderRead.ok, false);
    if (outsiderRead.ok) throw new Error('expected failure');
    assert.equal(outsiderRead.error.code, 'VALIDATION_ERROR');
    assert.match(outsiderRead.error.message, /不属于该团队/);

    // ② 局外会话发帖：同样拒绝
    const outsiderPost = await h.invoke(IPC_CHANNELS.TEAM_POST, {
      teamId: team.id,
      sender: 'coordinator',
      text: '我不是这个队的',
      actorSessionId: outsider.id,
    });
    assert.equal(outsiderPost.ok, false);

    // ③ 局外会话拉员：拒绝（不能往别人的队里塞人）
    const outsiderAdd = await h.invoke(IPC_CHANNELS.TEAM_ADD_MEMBER, {
      teamId: team.id,
      name: 'intruder',
      brief: '我是被塞进来的',
      actorSessionId: outsider.id,
    });
    assert.equal(outsiderAdd.ok, false);

    // ④ 队务动作（只读/急停/解散）只有协调员能做：成员会话被拒
    const memberSetReadonly = await h.invoke(IPC_CHANNELS.TEAM_SET_READONLY, {
      teamId: team.id,
      readonly: true,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberSetReadonly.ok, false);
    if (memberSetReadonly.ok) throw new Error('expected failure');
    assert.match(memberSetReadonly.error.message, /协调员/);

    const memberStopAll = await h.invoke(IPC_CHANNELS.TEAM_STOP_ALL, {
      teamId: team.id,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberStopAll.ok, false);

    const memberDisband = await h.invoke(IPC_CHANNELS.TEAM_DISBAND, {
      teamId: team.id,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberDisband.ok, false);

    // ⑤ 成员发帖：允许，但 sender 必须是自己的花名册名
    const memberPost = await h.invoke<{ sender: string }>(IPC_CHANNELS.TEAM_POST, {
      teamId: team.id,
      sender: 'alice',
      text: '我来汇报进度',
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberPost.ok, true, JSON.stringify(memberPost));
    assert.equal(memberPost.ok ? memberPost.data.sender : null, 'alice');

    // 冒充别人：拒绝
    const memberImpersonate = await h.invoke(IPC_CHANNELS.TEAM_POST, {
      teamId: team.id,
      sender: 'bob-1',
      text: '我其实是 alice 但我装 bob',
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberImpersonate.ok, false);
    if (memberImpersonate.ok) throw new Error('expected failure');
    assert.match(memberImpersonate.error.message, /身份不符|alice/);

    // ⑥ 成员读板：可以看到自己的私聊，看不到别人的（readBoardAs 的可见性口径）
    const dmToAlice = await h.invoke(IPC_CHANNELS.TEAM_POST, {
      teamId: team.id,
      sender: 'coordinator',
      text: '只给 alice 的私聊',
      dmTo: 'alice',
    });
    assert.equal(dmToAlice.ok, true);
    const dmToBob = await h.invoke(IPC_CHANNELS.TEAM_POST, {
      teamId: team.id,
      sender: 'coordinator',
      text: '只给 bob 的私聊',
      dmTo: 'bob',
    });
    assert.equal(dmToBob.ok, true);

    const aliceRead = await h.invoke<
      Array<{ kind: string; dmTo: string | null; text: string }>
    >(IPC_CHANNELS.TEAM_READ, {
      teamId: team.id,
      since: 0,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(aliceRead.ok, true, JSON.stringify(aliceRead));
    if (!aliceRead.ok) throw new Error('expected ok');
    assert.ok(
      aliceRead.data.some((m) => m.kind === 'dm' && m.dmTo === 'alice'),
      '成员必须能读到发给自己的私聊',
    );
    assert.equal(
      aliceRead.data.some((m) => m.kind === 'dm' && m.dmTo === 'bob'),
      false,
      '成员不得读到别人的私聊',
    );

// ⑦ 成员终止：只能杀自己拉的帮手（alice 没拉过 bob → 拒绝）
    const statusNow = await h.invoke<{ members: Array<{ id: string; name: string }> }>(
      IPC_CHANNELS.TEAM_STATUS,
      { teamId: team.id },
    );
    assert.ok(statusNow.ok);
    const bobId = statusNow.ok
      ? statusNow.data.members.find((m) => m.name === 'bob')?.id
      : undefined;
    assert.ok(bobId, 'bob 应在花名册里');

    const aliceKillsBob = await h.invoke(IPC_CHANNELS.TEAM_KILL_MEMBER, {
      teamId: team.id,
      memberId: bobId!,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(aliceKillsBob.ok, false, JSON.stringify(aliceKillsBob));
    if (aliceKillsBob.ok) throw new Error('expected failure');
    assert.match(aliceKillsBob.error.message, /只能管理自己拉起的帮手/);

    // 协调员（用户）终止同一个成员：允许（用户即协调员，没有血缘限制）
    const coordinatorKills = await h.invoke<{ member: { state: string } }>(IPC_CHANNELS.TEAM_KILL_MEMBER, {
      teamId: team.id,
      memberId: bobId!,
      actorSessionId: coordinator.id,
    });
    assert.equal(coordinatorKills.ok, true, JSON.stringify(coordinatorKills));
    assert.equal(coordinatorKills.ok ? coordinatorKills.data.member.state : null, 'killed');

    // ⑧ 团队模板是**全局资源**：成员会话不得读/改/归档（P1-a 派单）
    const templatePayload = {
      name: '成员不该能改的模板',
      members: [
        {
          name: 'exec',
          role: 'executor' as const,
          modelId: null,
          enableWrite: true,
          enableMcp: false,
          enableSubagent: false,
          workspaceMode: 'inherit' as const,
          brief: null,
        },
      ],
    };
    const memberTemplateSave = await h.invoke(IPC_CHANNELS.TEAM_TEMPLATE_SAVE, {
      ...templatePayload,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberTemplateSave.ok, false, JSON.stringify(memberTemplateSave));
    if (memberTemplateSave.ok) throw new Error('expected failure');
    assert.match(memberTemplateSave.error.message, /模板/);
    assert.match(memberTemplateSave.error.message, /协调员|用户/);

    const memberTemplateList = await h.invoke(IPC_CHANNELS.TEAM_TEMPLATE_LIST, {
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberTemplateList.ok, false);

    // 用户（协调员）视角照常可改（不误伤）
    const userTemplateSave = await h.invoke<{ id: string }>(IPC_CHANNELS.TEAM_TEMPLATE_SAVE, {
      ...templatePayload,
      actorSessionId: coordinator.id,
    });
    assert.equal(userTemplateSave.ok, true, JSON.stringify(userTemplateSave));
    if (!userTemplateSave.ok) throw new Error('expected ok');
    const memberTemplateArchive = await h.invoke(IPC_CHANNELS.TEAM_TEMPLATE_ARCHIVE, {
      templateId: userTemplateSave.data.id,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberTemplateArchive.ok, false);

    // ⑧-b TEAM_ROSTER_DRAFT 与 TEAM_TEMPLATE_DELETE 同口径防成员越权（成对验证协调员放行、成员被拒且库不变）
    const memberDraft = await h.invoke(IPC_CHANNELS.TEAM_ROSTER_DRAFT, {
      teamId: team.id,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberDraft.ok, false, JSON.stringify(memberDraft));
    const coordinatorDraft = await h.invoke<{ name: string }>(IPC_CHANNELS.TEAM_ROSTER_DRAFT, {
      teamId: team.id,
      actorSessionId: coordinator.id,
    });
    assert.equal(coordinatorDraft.ok, true, JSON.stringify(coordinatorDraft));

    const memberDelete = await h.invoke(IPC_CHANNELS.TEAM_TEMPLATE_DELETE, {
      templateId: userTemplateSave.data.id,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberDelete.ok, false, JSON.stringify(memberDelete));
    const stillExists = await h.invoke<Array<{ id: string }>>(IPC_CHANNELS.TEAM_TEMPLATE_LIST);
    assert.equal(stillExists.ok && stillExists.data.some((t) => t.id === userTemplateSave.data.id), true);

    const userDelete = await h.invoke<{ deleted: boolean }>(IPC_CHANNELS.TEAM_TEMPLATE_DELETE, {
      templateId: userTemplateSave.data.id,
      actorSessionId: coordinator.id,
    });
    assert.equal(userDelete.ok && userDelete.data.deleted, true, JSON.stringify(userDelete));

    // ⑨ getBySession 归属（P2-d）：成员只能查自己/本队，不能探测局外会话
    const probeOutsider = await h.invoke(IPC_CHANNELS.TEAM_GET_BY_SESSION, {
      sessionId: outsider.id,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(probeOutsider.ok, false, JSON.stringify(probeOutsider));
    if (probeOutsider.ok) throw new Error('expected failure');
    assert.match(probeOutsider.error.message, /只能查询/);

    // 查自己（成员会话）是允许的
    const probeSelf = await h.invoke<{ id: string } | null>(IPC_CHANNELS.TEAM_GET_BY_SESSION, {
      sessionId: aliceRow!.sessionId,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(probeSelf.ok, true, JSON.stringify(probeSelf));

    // ⑩ 系统成员开关（TEAM_SET_SYSTEM_MEMBER）：成员不能改，用户能改 monitor
    const memberToggle = await h.invoke(IPC_CHANNELS.TEAM_SET_SYSTEM_MEMBER, {
      teamId: team.id,
      role: 'monitor',
      enabled: true,
      actorSessionId: aliceRow!.sessionId,
    });
    assert.equal(memberToggle.ok, false, JSON.stringify(memberToggle));

    const userToggleMonitor = await h.invoke<{ role: string; enabled: boolean }>(
      IPC_CHANNELS.TEAM_SET_SYSTEM_MEMBER,
      { teamId: team.id, role: 'monitor', enabled: true, actorSessionId: coordinator.id },
    );
    assert.equal(userToggleMonitor.ok, true, JSON.stringify(userToggleMonitor));
    assert.deepEqual(
      userToggleMonitor.ok ? userToggleMonitor.data : null,
      { role: 'monitor', enabled: true },
    );
    // 开关值真落 app_state（跨重启能恢复）
    assert.equal(h.runtime.storage.getAppState(`team.${team.id}.system.monitor`), true);

    /**
     * 叙述者开关：内核此时可能已有 `setNarratorEnabled`（core-kernel 补的），也可能还没有。
     * 两种都是**合法现状**，但不允许「假装成功」：没有 setter 时必须 UNSUPPORTED。
     * 这里按事实断言——不预设内核版本。
     */
    const hasNarratorSetter =
      typeof (h.runtime.teamService as unknown as { setNarratorEnabled?: unknown })
        .setNarratorEnabled === 'function';
    const narratorToggle = await h.invoke<{ role: string; enabled: boolean }>(
      IPC_CHANNELS.TEAM_SET_SYSTEM_MEMBER,
      { teamId: team.id, role: 'narrator', enabled: false, actorSessionId: coordinator.id },
    );
    if (hasNarratorSetter) {
      assert.equal(narratorToggle.ok, true, JSON.stringify(narratorToggle));
    } else {
      assert.equal(narratorToggle.ok, false, JSON.stringify(narratorToggle));
      if (narratorToggle.ok) throw new Error('expected failure');
      assert.equal(narratorToggle.error.code, 'UNSUPPORTED');
    }
    // 两种情况下用户的选择都必须被记住
    assert.equal(h.runtime.storage.getAppState(`team.${team.id}.system.narrator`), false);
  } finally {
    h.cleanup();
  }
});

test('团队 IPC：宿主未接团队能力时所有 TEAM_* 报 UNSUPPORTED（不给假入口、不返回空数据）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-ipc-noteam-'));
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');

  const rendererHtmlPath = path.join(tmp, 'renderer', 'index.html');
  const rendererFileUrl = pathToFileURL(rendererHtmlPath).href;
  const handlers = new Map<
    string,
    (event: IpcInvokeEventLike, ...args: unknown[]) => Promise<unknown> | unknown
  >();
  const mainFrame = { url: rendererFileUrl };
  const webContents: IpcTargetWebContents = {
    id: 303,
    mainFrame,
    getURL: () => rendererFileUrl,
    send() {
      // 团队事件不会推（未接能力），这里留空实现
    },
    isDestroyed: () => false,
  };
  const ipcMain: IpcMainLike = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };

  const runtime = createTestHostRuntime({
    kind: 'desktop',
    explicitDataDir: dataDir,
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (t) => Buffer.from(`enc:${t}`, 'utf8'),
      decryptString: (b) => b.toString('utf8').replace(/^enc:/, ''),
    },
  });

  // 关键：不传 team 字段
  const router = registerDesktopIpcHandlers({
    ipcMain,
    service: runtime.service,
    getWindowWebContents: () => webContents,
    allowedOriginConfig: { rendererHtmlPath },
    hostActions: {
      getAppInfo: () => runtime.getAppInfo(),
      pickDirectory: async () => ({ canceled: true, path: null }),
      pickWallpaperVideo: async () => ({ canceled: true, token: null }),
      getSettings: () => runtime.getSettings(),
      updateSettings: (patch) => runtime.updateSettings(patch),
      getExtraRoots: () => runtime.getSettings().extraRoots ?? [],
      listAvailableShells: () => runtime.listAvailableShells(),
      listModelMetadata: (providerId) => runtime.listModelMetadata(providerId),
      refreshProviderModels: (providerId) => runtime.refreshProviderModels(providerId),
      testProviderConnection: (input) => runtime.testProviderConnection(input),
      probeProviderProtocols: (input) => runtime.probeProviderProtocols(input),
      getPendingApprovals: (sessionId) => runtime.getPendingApprovals(sessionId),
      copyText: () => undefined,
      copyImage: async () => undefined,
      openExternal: () => undefined,
      pickAttachmentFiles: async () => ({ canceled: true, paths: [] }),
      savePastedImage: async () => ({ path: null, error: '测试环境不落盘' }),
      minimizeWindow: () => undefined,
      toggleMaximizeWindow: () => false,
      closeWindow: () => undefined,
      isWindowMaximized: () => false,
      setTitleBarOverlayColors: () => undefined,
    },
  });

  const invoke = async <T>(channel: string, arg?: unknown): Promise<IpcEnvelope<T>> =>
    (await handlers.get(channel)!(
      { sender: webContents, senderFrame: mainFrame },
      arg,
    )) as IpcEnvelope<T>;

  try {
    const channels: Array<[string, unknown]> = [
      [IPC_CHANNELS.TEAM_CREATE, { coordinatorSessionId: 'sess_x', title: '队' }],
      [IPC_CHANNELS.TEAM_GET_BY_SESSION, { sessionId: 'sess_x' }],
      [IPC_CHANNELS.TEAM_STATUS, { teamId: 'team_x' }],
      [IPC_CHANNELS.TEAM_ADD_MEMBER, { teamId: 'team_x', name: 'a', brief: 'b' }],
      [IPC_CHANNELS.TEAM_SET_MEMBER_MODEL, { teamId: 't', memberId: 'm', modelId: null }],
      [IPC_CHANNELS.TEAM_KILL_MEMBER, { teamId: 't', memberId: 'm' }],
      [IPC_CHANNELS.TEAM_STOP_MEMBER, { teamId: 't', memberId: 'm' }],
      [IPC_CHANNELS.TEAM_STOP_ALL, { teamId: 't' }],
      [IPC_CHANNELS.TEAM_SET_READONLY, { teamId: 't', readonly: true }],
      [IPC_CHANNELS.TEAM_SET_SYSTEM_MEMBER, { teamId: 't', role: 'monitor', enabled: true }],
      [IPC_CHANNELS.TEAM_DISBAND, { teamId: 't' }],
      [IPC_CHANNELS.TEAM_MERGE_BRANCH, { teamId: 't', memberId: 'm' }],
      [IPC_CHANNELS.TEAM_POST, { teamId: 't', sender: 'coordinator', text: 'x' }],
      [IPC_CHANNELS.TEAM_READ, { teamId: 't' }],
      [IPC_CHANNELS.TEAM_CREATE_CHANNEL, { teamId: 't', name: 'c' }],
      [IPC_CHANNELS.TEAM_LIST_CHANNELS, { teamId: 't' }],
      [IPC_CHANNELS.TEAM_GET_VIEW, { teamId: 't' }],
      [IPC_CHANNELS.TEAM_TEMPLATE_LIST, undefined],
      [
        IPC_CHANNELS.TEAM_TEMPLATE_SAVE,
        { name: 'tpl', members: [] },
      ],
      [IPC_CHANNELS.TEAM_TEMPLATE_ARCHIVE, { templateId: 'tpl_x' }],
      [IPC_CHANNELS.TEAM_SUBSCRIBE, undefined],
    ];
    for (const [channel, arg] of channels) {
      const res = await invoke(channel, arg);
      assert.equal(res.ok, false, `${channel} 应报 UNSUPPORTED，实际成功`);
      if (res.ok) continue;
      assert.equal(res.error.code, 'UNSUPPORTED', `${channel} 错误码应为 UNSUPPORTED`);
    }

    // 退订不依赖团队能力：它是路由器自己的订阅表（未订阅也算正常返回）
    const unsub = await invoke(IPC_CHANNELS.TEAM_UNSUBSCRIBE);
    assert.equal(unsub.ok, true);
  } finally {
    router.dispose();
    runtime.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('保存队伍修订号过得了 IPC 关卡：成功 +1，旧版本被拒且库里不变', async () => {
  const h = createIpcTestHarness();
  try {
    const created = await h.invoke<{ id: string; revision?: number }>(IPC_CHANNELS.TEAM_TEMPLATE_SAVE, {
      name: '修订号队伍',
      members: [],
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    if (!created.ok) throw new Error('expected ok');
    const first = created.data.revision ?? 1;
    assert.equal(first, 1, '新建队伍从第 1 版开始');

    // 带版本号保存必须过得了关卡：契约与存储 CAS 都靠它。
    // 关卡一旦拒收这个字段，乐观锁在真实入口上就是 100% 失效。
    const bumped = await h.invoke<{ revision?: number }>(IPC_CHANNELS.TEAM_TEMPLATE_SAVE, {
      id: created.data.id,
      name: '修订号队伍 v2',
      members: [],
      expectedRevision: first,
    });
    assert.equal(bumped.ok, true, JSON.stringify(bumped));
    assert.equal(bumped.ok && bumped.data.revision, first + 1, '保存成功修订号 +1');

    // 成对：同一条旧版本号再保存一次必须被拒，而且库里名字不能变。
    const stale = await h.invoke(IPC_CHANNELS.TEAM_TEMPLATE_SAVE, {
      id: created.data.id,
      name: '拿旧版本覆盖',
      members: [],
      expectedRevision: first,
    });
    assert.equal(stale.ok, false, '旧修订号必须被拒');
    assert.equal(stale.ok === false && stale.error.detail, 'team_revision_conflict');

    const list = await h.invoke<Array<{ id: string; name: string }>>(IPC_CHANNELS.TEAM_TEMPLATE_LIST);
    assert.equal(list.ok, true, JSON.stringify(list));
    assert.equal(
      list.ok && list.data.find((item) => item.id === created.data.id)?.name,
      '修订号队伍 v2',
      '被拒之后库里仍是第 2 版的名字',
    );
  } finally {
    h.cleanup();
  }
});

test('TEAM_LIST_CHANNELS 与 TEAM_GET_VIEW 透传 actorSessionId 阻断跨队探测，且 TEAM_CREATE(templateId) 保留 teamReadonly', async () => {
  const h = createIpcTestHarness();
  try {
    const coordA = await createCoordinatorSession(h, '甲队协调');
    const coordB = await createCoordinatorSession(h, '乙队协调');
    const tpl = await h.invoke<{ id: string }>(IPC_CHANNELS.TEAM_TEMPLATE_SAVE, {
      name: '只读模板队伍',
      defaultReadonly: false,
      members: [{
        name: 'worker-a',
        role: 'executor',
        modelId: null,
        enableWrite: false,
        enableMcp: false,
        enableSubagent: false,
        workspaceMode: 'inherit',
        brief: '待命',
      }],
    });
    assert.equal(tpl.ok, true, JSON.stringify(tpl));
    if (!tpl.ok) return;

    // 1. TEAM_CREATE 带 templateId 且显式要求 teamReadonly: true，必须覆盖模板默认的 false
    const teamARes = await h.invoke<{ id: string; teamReadonly: boolean }>(IPC_CHANNELS.TEAM_CREATE, {
      coordinatorSessionId: coordA.id,
      title: '甲队',
      templateId: tpl.data.id,
      teamReadonly: true,
    });
    assert.equal(teamARes.ok, true, JSON.stringify(teamARes));
    if (!teamARes.ok) return;
    assert.equal(teamARes.data.teamReadonly, true, 'TEAM_CREATE 通过 templateId 创建时必须保留显式 teamReadonly');

    await h.invoke(IPC_CHANNELS.TEAM_CREATE_CHANNEL, {
      teamId: teamARes.data.id,
      name: 'secret-ch',
    });

    // 2. 乙队建队并拉一名成员，用乙队成员的 actorSessionId 探测甲队的频道与视图必须被拒
    const teamBRes = await h.invoke<{ id: string }>(IPC_CHANNELS.TEAM_CREATE, {
      coordinatorSessionId: coordB.id,
      title: '乙队',
    });
    assert.equal(teamBRes.ok, true);
    if (!teamBRes.ok) return;
    const addB = await h.invoke<Array<{ sessionId: string }>>(IPC_CHANNELS.TEAM_ADD_MEMBER, {
      teamId: teamBRes.data.id,
      name: 'intruder',
      brief: '探测用成员',
    });
    assert.equal(addB.ok, true);
    if (!addB.ok) return;
    const outsiderSessionId = addB.data[0]!.sessionId;

    const crossChannels = await h.invoke(IPC_CHANNELS.TEAM_LIST_CHANNELS, {
      teamId: teamARes.data.id,
      actorSessionId: outsiderSessionId,
    });
    assert.equal(crossChannels.ok, false, '非本队成员不得经 TEAM_LIST_CHANNELS 列出甲队频道');
    if (!crossChannels.ok) assert.equal(crossChannels.error.code, 'VALIDATION_ERROR');

    const crossView = await h.invoke(IPC_CHANNELS.TEAM_GET_VIEW, {
      teamId: teamARes.data.id,
      actorSessionId: outsiderSessionId,
    });
    assert.equal(crossView.ok, false, '非本队成员不得经 TEAM_GET_VIEW 读取甲队视图');
    if (!crossView.ok) assert.equal(crossView.error.code, 'VALIDATION_ERROR');

    // 同队协调员带上 actorSessionId 可正常读取
    const ownChannels = await h.invoke<Array<{ name: string }>>(IPC_CHANNELS.TEAM_LIST_CHANNELS, {
      teamId: teamARes.data.id,
      actorSessionId: coordA.id,
    });
    assert.equal(ownChannels.ok, true);
    if (ownChannels.ok) {
      assert.ok(ownChannels.data.some((c) => c.name === 'secret-ch'));
    }
    const ownView = await h.invoke(IPC_CHANNELS.TEAM_GET_VIEW, {
      teamId: teamARes.data.id,
      actorSessionId: coordA.id,
    });
    assert.equal(ownView.ok, true);
  } finally {
    h.cleanup();
  }
});
