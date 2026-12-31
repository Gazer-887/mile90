import assert from 'node:assert/strict';
import { afterAll, expect, test } from 'vitest';
import { CoreError } from '../../src/core/errors.js';
import { CollaborationLibrary } from '../../src/core/collaboration-library.js';
import { AgentProfileStore } from '../../src/core/subagent/agent-profile-store.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import {
  TeamService,
  mentionTargetsName,
  parseMentions,
  type TeamSessionRunner,
} from '../../src/core/team-service.js';
import type {
  BoardMessage,
  TeamMember,
  TeamMessageKind,
  UsageRecord,
} from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

test('保存的队伍等所有成员就绪，副本失败后重试只补齐缺失的成员，并为另一个会话生成独立历史', async () => {
  const ctx = createIsolatedTestContext('jiushililu-collaboration-start-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, requireTestMarker: true });
  try {
    const library = new CollaborationLibrary(storage, new AgentProfileStore({ dataDir: ctx.dataDir }), []);
    let workspaceReady = false;
    const service = new TeamService({
      storage,
      collaboration: library,
      provisionWorkspace: async (input) => ({
        mode: workspaceReady ? input.requestedMode : 'inherit',
        requestedMode: input.requestedMode, workspacePath: ctx.workspaceDir,
        degraded: !workspaceReady, notice: workspaceReady ? null : '副本准备失败', branch: null,
      }),
    });
    const roster = storage.saveTeamTemplate({
      name: '可复用小队',
      members: ['worker', 'review'].map((name) => ({
        name, role: 'executor', enableWrite: true, enableMcp: false, enableSubagent: false,
        workspaceMode: name === 'worker' ? 'inherit' : 'share', modelId: null, brief: '上一会话的保密任务',
      })),
    });
    const selection = { kind: 'team', title: roster.name, templateId: roster.id } as const;
    const launch = { requestId: 'launch-a', createSession: { workspaceRoot: ctx.workspaceDir }, selection };
    const first = await service.collaborationStart(launch);
    expect(first.status).toBe('failed');
    expect(first.error).toContain('副本准备失败');
    expect(first.team).not.toBeNull();
    const originalMember = storage.getTeamMemberByName(first.team!.id, 'worker');
    expect(originalMember).not.toBeNull();
    expect(() => service.postMessage({ teamId: first.team!.id, sender: 'coordinator', text: '@worker 派第一道任务' }))
      .toThrow(/就绪/);
    workspaceReady = true;
    const second = await service.collaborationStart(launch);
    expect(second.status).toBe('ready');
    expect(second.session.id).toBe(first.session.id);
    expect(storage.getTeamMemberByName(second.team!.id, 'worker')?.id).toBe(originalMember!.id);
    service.postMessage({ teamId: second.team!.id, sender: 'coordinator', text: '只属于第一次的留言' });
    expect(storage.readTeamMessages(second.team!.id).some((item) => item.text.includes('只属于第一次'))).toBe(true);
    const other = await service.collaborationStart({ ...launch, requestId: 'launch-b' });
    expect(other.status).toBe('ready');
    expect(other.session.id).not.toBe(second.session.id);
    expect(storage.getTeamMemberByName(other.team!.id, 'worker')?.sessionId).not.toBe(originalMember!.sessionId);
    const board = storage.readTeamMessages(other.team!.id);
    expect(board).toHaveLength(1);
    expect(board.map((item) => item.text).join('\n')).not.toMatch(/只属于第一次|上一会话的保密任务/);

    // 计划态新建会话启动团队应在 reserve 前拒绝，不遗留空会话或失败 start 行。
    const sessionCountBefore = storage.listSessions(null).length;
    await expect(
      service.collaborationStart({
        requestId: 'launch-plan',
        createSession: { workspaceRoot: ctx.workspaceDir, workMode: 'plan' },
        selection,
      }),
    ).rejects.toThrow(/计划模式/);
    expect(storage.listSessions(null).length).toBe(sessionCountBefore);
    expect(storage.getCollaborationStart('launch-plan')).toBeNull();
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

/**
 * 团队服务内核单测（M4 切片 2）。
 *
 * 口径：工具面用 stub（不加载 team-tools 的真实执行链），运行器用假实现（不跑真模型），
 * 但存储用**真 SqliteStorage**——状态机/游标/定时器这些恰恰是「落库才成立」的语义，
 * 用内存假库测等于只测了自己写的 if。生产库通过 createIsolatedTestContext 的临时目录隔离。
 */

interface Harness {
  storage: SqliteStorage;
  service: TeamService;
  clock: MutableClock;
  teamId: string;
  coordinatorSessionId: string;
  workspaceDir: string;
  cleanup(): void;
}

/** 可控运行器：记录每轮请求，由测试决定何时收尾（不真的跑模型）。 */
interface FakeRunner extends TeamSessionRunner {
  calls: Array<{ sessionId: string; text: string; modelId?: string | null }>;
  injections: Array<{ sessionId: string; text: string }>;
  cancellations: string[];
  /** 每次 runTurn 都返回它；需要「跑完」时用 `release()` 放行。 */
  pending: Array<() => void>;
  /** 让下一轮立刻抛错（模拟供应商失败）。 */
  failNextWith: Error | null;
  releaseAll(): void;
  runningSessions: Set<string>;
}

function fakeRunner(storage?: SqliteStorage): FakeRunner {
  const runner: FakeRunner = {
    calls: [],
    injections: [],
    cancellations: [],
    pending: [],
    failNextWith: null,
    runningSessions: new Set<string>(),
    releaseAll() {
      while (runner.pending.length > 0) {
        const release = runner.pending.shift()!;
        release();
      }
    },
    async runTurn(input) {
      runner.calls.push({ ...input });
      runner.runningSessions.add(input.sessionId);
      if (runner.failNextWith) {
        const error = runner.failNextWith;
        runner.failNextWith = null;
        runner.runningSessions.delete(input.sessionId);
        throw error;
      }
      // 模拟一轮真实对话落库：与 SessionService 一样建 turn + user/assistant 消息。
      // 「热切保历史」这类断言必须看到真实历史才成立，否则测的是空数组等于没测。
      if (storage) {
        const turn = storage.createTurn({
          id: `turn_${Math.random().toString(16).slice(2)}`,
          sessionId: input.sessionId,
          providerId: 'p1',
          modelId: input.modelId ?? 'm1',
        });
        storage.upsertMessage({
          id: `msg_u_${turn.id}`,
          sessionId: input.sessionId,
          turnId: turn.id,
          role: 'user',
          content: input.text,
          status: 'completed',
        });
        storage.upsertMessage({
          id: `msg_a_${turn.id}`,
          sessionId: input.sessionId,
          turnId: turn.id,
          role: 'assistant',
          content: '收到',
          status: 'completed',
        });
        storage.updateTurn(turn.id, { status: 'completed', endedAt: new Date().toISOString() });
      }
      await new Promise<void>((resolve) => runner.pending.push(resolve));
      runner.runningSessions.delete(input.sessionId);
    },
    inject(input) {
      runner.injections.push({ ...input });
    },
    cancel(sessionId) {
      runner.cancellations.push(sessionId);
      runner.runningSessions.delete(sessionId);
    },
    isRunning(sessionId) {
      return runner.runningSessions.has(sessionId);
    },
  };
  return runner;
}

/** 可手动触发的调度器：不依赖真 setTimeout，测试能精确控制「静默 20 秒到了」。 */
interface FakeScheduler {
  entries: Array<{ fn: () => void; delayMs: number; id: number; cleared: boolean }>;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  /** 触发所有还活着的定时器（按登记顺序）。 */
  flush(): void;
  /** 只触发延迟 <= maxDelay 的（模拟「时间只过了一点」）。 */
  flushWithin(maxDelay: number): void;
  live(): Array<{ fn: () => void; delayMs: number; id: number }>;
}

function fakeScheduler(): FakeScheduler {
  let seq = 0;
  const entries: FakeScheduler['entries'] = [];
  return {
    entries,
    setTimer(fn, delayMs) {
      seq += 1;
      const entry = { fn, delayMs, id: seq, cleared: false };
      entries.push(entry);
      return entry.id;
    },
    clearTimer(handle) {
      const entry = entries.find((item) => item.id === handle);
      if (entry) entry.cleared = true;
    },
    flush() {
      for (const entry of [...entries]) {
        if (entry.cleared) continue;
        entry.cleared = true;
        entry.fn();
      }
    },
    flushWithin(maxDelay) {
      for (const entry of [...entries]) {
        if (entry.cleared) continue;
        if (entry.delayMs > maxDelay) continue;
        entry.cleared = true;
        entry.fn();
      }
    },
    live() {
      return entries.filter((entry) => !entry.cleared).map(({ fn, delayMs, id }) => ({ fn, delayMs, id }));
    },
  };
}

function setup(
  options: {
    runner?: FakeRunner | null;
    scheduler?: FakeScheduler;
    narrator?: { enabled?: boolean; silentMs?: number; backlog?: number };
    monitor?: { enabled?: boolean };
    softLimits?: { maxRunning?: number; maxMembers?: number };
    releaseWorkspace?: (member: TeamMember) => string | null;
  } = {},
): Harness & { runner: FakeRunner; scheduler: FakeScheduler } {
  const ctx = createIsolatedTestContext('jsll-team-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  // 运行器始终建一个假实例（断言要看它记录了什么），只是按需决定是否交给服务：
  // 「没接运行器」这一支也要能断言「它一次都没被调用」。
  const runner = options.runner ?? fakeRunner(storage);
  const scheduler = options.scheduler ?? fakeScheduler();
  const service = new TeamService({
    storage,
    clock,
    ...(options.runner === null ? {} : { runner }),
    scheduler,
    ...(options.narrator ? { narrator: options.narrator } : {}),
    ...(options.monitor ? { monitor: options.monitor } : {}),
    ...(options.softLimits ? { softLimits: options.softLimits } : {}),
    ...(options.releaseWorkspace ? { releaseWorkspace: options.releaseWorkspace } : {}),
  });
  const coordinator = storage.createSession({
    title: '协调会话',
    workspaceRoot: ctx.workspaceDir,
  });
  const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '测试队' });
  return {
    storage,
    service,
    clock,
    teamId: team.id,
    coordinatorSessionId: coordinator.id,
    workspaceDir: ctx.workspaceDir,
    runner,
    scheduler,
    cleanup: () => {
      storage.close();
      ctx.cleanup();
    },
  };
}

function historyMessages(harness: Harness): BoardMessage[] {
  return harness.service.readBoard({ teamId: harness.teamId });
}

function usageRecord(
  sessionId: string,
  turnId: string,
  overrides: Partial<UsageRecord> = {},
): UsageRecord {
  return {
    id: `usage_${sessionId}_${Math.random().toString(16).slice(2)}`,
    callId: overrides.callId ?? `call_${Math.random().toString(16).slice(2)}`,
    sessionId,
    turnId,
    role: 'main',
    providerId: 'p1',
    modelId: 'm1',
    status: 'completed',
    inputTokens: 100,
    uncachedInputTokens: 40,
    outputTokens: 20,
    cacheReadTokens: 60,
    cacheWriteTokens: 5,
    reasoningTokens: 3,
    totalTokens: 120,
    cacheInclusion: null,
    outputDurationMs: null,
    totalDurationMs: null,
    contextInputTokens: null,
    contextWindowTokens: null,
    createdAt: '2026-11-13T10:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------- 1. 生命周期状态机

test('add：建 kind=member 子会话（parent=协调会话）+ 花名册 waiting + brief 首条留言，随后唤醒并跑完睡下', async () => {
  const h = setup();
  try {
    const member = await h.service.addMember({
      teamId: h.teamId,
      name: 'alice',
      brief: '请实现登录模块',
      role: 'executor',
    });

    const session = h.storage.getSession(member.sessionId);
    assert.ok(session);
    assert.equal(session.kind, 'member');
    assert.equal(session.parentSessionId, h.coordinatorSessionId);
    assert.equal(session.workspaceRoot, h.workspaceDir);
    assert.equal(member.state, 'working', 'add 后应立刻进入 working（已唤醒）');
    assert.equal(member.workspaceMode, 'inherit');

    // brief 必须落成带 mention 的留言，否则叫不醒任何人。
    const board = historyMessages(h);
    const brief = board.find((message) => message.text.includes('请实现登录模块'));
    assert.ok(brief, 'brief 应作为首条留言落库');
    assert.deepEqual(brief.mentions, ['alice']);

    // 跑完 → 自动睡下（waiting），零租约。
    h.runner.releaseAll();
    await h.service.settle();
    const settled = h.storage.getTeamMember(member.id)!;
    assert.equal(settled.state, 'waiting');
    assert.equal(h.storage.getSessionLease(member.sessionId), null, '睡下后不应持有租约');
  } finally {
    h.cleanup();
  }
});

test('add：n 批量派生 -1..-k，重名逐条失败不整批回滚；tasks 分片各带 brief', async () => {
  const h = setup({ runner: null });
  try {
    for (let index = 1; index <= 3; index += 1) {
      await h.service.addMember({
        teamId: h.teamId,
        name: `worker-${index}`,
        brief: `分片任务 ${index}`,
      });
    }
    const names = h.storage.listTeamMembers(h.teamId).map((member) => member.name);
    assert.deepEqual(names, ['coordinator', 'worker-1', 'worker-2', 'worker-3']);

    // 重名：单条失败，已存在的成员与新建的其他成员都不受影响。
    await assert.rejects(
      h.service.addMember({ teamId: h.teamId, name: 'worker-1', brief: '重复' }),
      /已存在/,
    );
    await h.service.addMember({ teamId: h.teamId, name: 'worker-4', brief: '第四个' });
    assert.equal(h.storage.listTeamMembers(h.teamId).length, 5);
  } finally {
    h.cleanup();
  }
});

test('add：宿主未接副本端口时 share/branch 降级 inherit 并留言说明原因（永不抛错）', async () => {
  const h = setup({ runner: null });
  try {
    const member = await h.service.addMember({
      teamId: h.teamId,
      name: 'isolated',
      brief: '写点东西',
      workspaceMode: 'branch',
    });
    // 降级是**正确行为**：副本建不出来不该让「拉个成员」整体失败，但必须说清原因，
    // 否则用户以为隔离了、其实共用工作区（假隔离比降级危险得多）。
    assert.equal(member.workspaceMode, 'inherit');
    assert.equal(member.workspacePath, h.workspaceDir);
    const board = h.service.readBoard({ teamId: h.teamId });
    assert.ok(
      board.some(
        (message) =>
          message.kind === 'system' && message.text.includes('尚未接入工作区副本能力'),
      ),
      '必须留系统行说明为什么没隔离',
    );
    assert.ok(
      board.some((message) => message.text.includes('共用协调会话工作区（inherit）')),
      '必须说清实际落到了哪里',
    );
  } finally {
    h.cleanup();
  }
});

test('add：注入副本端口后 share/branch 真落副本路径；端口返回降级时转达它的人话', async () => {
  const ctx = createIsolatedTestContext('jsll-team-provision-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const calls: Array<{ teamId: string; teamTitle?: string | null; memberName: string; requestedMode: string }> = [];
  try {
    const service = new TeamService({
      storage,
      clock,
      scheduler: fakeScheduler(),
      provisionWorkspace: async (input) => {
        calls.push({
          teamId: input.teamId,
          teamTitle: input.teamTitle,
          memberName: input.memberName,
          requestedMode: input.requestedMode,
        });
        if (input.memberName === 'degraded') {
          return {
            mode: 'inherit' as const,
            requestedMode: input.requestedMode,
            workspacePath: input.coordinatorWorkspaceRoot,
            degraded: true,
            notice: '没装 git，无法建副本。',
            branch: null,
          };
        }
        // 真副本路径必须在 dataDir 之外（存储隔离铁闸）。
        return {
          mode: input.requestedMode,
          requestedMode: input.requestedMode,
          workspacePath: `${ctx.rootDir}/team-ws/${input.memberName}`,
          degraded: false,
          notice: null,
          branch: input.requestedMode === 'branch' ? `team/${input.memberName}` : null,
        };
      },
    });
    const coordinator = storage.createSession({ title: '协调', workspaceRoot: ctx.workspaceDir });
    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '隔离队' });

    const branched = await service.addMember({
      teamId: team.id,
      name: 'iso',
      brief: 'a',
      workspaceMode: 'branch',
    });
    assert.equal(branched.workspaceMode, 'branch', '注入端口后必须真建副本');
    assert.ok(branched.workspacePath.endsWith('iso'), 'workspacePath 必须是副本真实路径');
    assert.equal(storage.getSession(branched.sessionId)!.workspaceRoot, branched.workspacePath);
    // U4-B 接缝（#249②）：share/branch 成员的职责文案必须含提交指引——
    // 合并判据是「有没有新提交」，不教它提交，活做完了也进不了主仓。
    const branchedContext = service.describeMemberContext(branched.sessionId);
    assert.ok(branchedContext, '副本成员应有身份提示');
    assert.match(branchedContext!, /git commit/, '独立副本成员必须被告知改完要提交');
    assert.match(branchedContext!, /没有提交/, '必须说清不提交的后果（合并被拒）');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.requestedMode, 'branch');
    // U4-A 接缝（#281②）：队名必须透传给副本装配方——git 身份兜底的作者名要可归因到队。
    assert.equal(calls[0]!.teamTitle, '隔离队', 'provision 入参必须带真实队名');

    const degraded = await service.addMember({
      teamId: team.id,
      name: 'degraded',
      brief: 'b',
      workspaceMode: 'share',
    });
    assert.equal(degraded.workspaceMode, 'inherit', '端口自己降级时服务必须照办');
    const board = service.readBoard({ teamId: team.id });
    assert.ok(
      board.some((message) => message.text.includes('没装 git，无法建副本。')),
      '端口的人话要原样转达（不二次加工）',
    );
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------- 2. 唤醒 / 睡下零租约

test('wake：不走队列而是新起一轮；睡下后写续读游标，下一次唤醒从游标读增量', async () => {
  const h = setup();
  try {
    const member = await h.service.addMember({
      teamId: h.teamId,
      name: 'alice',
      brief: '第一件事',
    });
    h.runner.releaseAll();
    await h.service.settle();

    // 睡下后的续读游标 == 当时的板头（睡下即「已读到最新」）。
    const headAfterNap = h.service.boardHead(h.teamId);
    const queuedBefore = h.storage.listQueuedMessages(member.sessionId);
    assert.equal(queuedBefore.length, 0, '唤醒不得依赖队列（队列 stop/error 后会暂停）');

    h.service.postMessage({
      teamId: h.teamId,
      sender: 'coordinator',
      text: '@alice 接着做第二步',
    });
    await Promise.resolve();
    assert.equal(h.runner.calls.length, 2, '发帖应叫醒成员再起一轮');
    const secondPrompt = h.runner.calls[1]!.text;
    assert.match(secondPrompt, /被唤醒/);
    assert.match(secondPrompt, /接着做第二步/, '唤醒提示里应带触发它的留言');
    assert.equal(h.storage.listQueuedMessages(member.sessionId).length, 0);

    h.runner.releaseAll();
    await h.service.settle();
    assert.ok(h.service.boardHead(h.teamId) >= headAfterNap);
  } finally {
    h.cleanup();
  }
});

test('working 成员收到 @：走 inject 插话通道，不叠第二轮', async () => {
  const h = setup();
  try {
    const member = await h.service.addMember({
      teamId: h.teamId,
      name: 'alice',
      brief: '长任务',
    });
    assert.equal(h.runner.calls.length, 1);

    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice 补充需求' });
    assert.equal(h.runner.calls.length, 1, 'working 时不许再起一轮');
    assert.equal(h.runner.injections.length, 1);
    assert.equal(h.runner.injections[0]!.sessionId, member.sessionId);
    assert.match(h.runner.injections[0]!.text, /补充需求/);

    h.runner.releaseAll();
    await h.service.settle();
  } finally {
    h.cleanup();
  }
});

test('team_wait：parkMember 置 waiting + 登记收尾请求（session 侧消费一次即清）', async () => {
  const h = setup();
  try {
    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: '干活' });
    h.service.parkMember({
      teamId: h.teamId,
      memberId: member.id,
      since: 3,
      mentionsOnly: true,
    });
    assert.equal(h.storage.getTeamMember(member.id)!.state, 'waiting');
    assert.equal(h.service.consumeParkRequest(member.sessionId), true);
    assert.equal(h.service.consumeParkRequest(member.sessionId), false, '收尾请求只能用一次');

    // 游标落库：重启后（新服务实例）仍能读到 3。
    const again = new TeamService({ storage: h.storage, clock: h.clock, scheduler: fakeScheduler() });
    again.parkMember({ teamId: h.teamId, memberId: member.id, since: 7, mentionsOnly: false });
    const stored = h.storage.getAppState(`team.member.cursor.${member.id}`) as {
      since: number;
      mentionsOnly: boolean;
    };
    assert.deepEqual(stored, { since: 7, mentionsOnly: false });
    h.runner.releaseAll();
    await h.service.settle();
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 3. kill 边界

test('kill：只能杀自己拉起的帮手（服务层硬校验，不只靠工具层）', async () => {
  const h = setup({ runner: null });
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    const bob = await h.service.addMember({ teamId: h.teamId, name: 'bob', brief: 'b' });
    const helper = await h.service.addMember(
      { teamId: h.teamId, name: 'alice-1', brief: '帮 alice' },
      { spawnedByMemberId: alice.id },
    );
    assert.equal(helper.spawnedByMemberId, alice.id);

    // bob 不能杀 alice 的帮手
    await assert.rejects(
      async () => h.service.killMember({ teamId: h.teamId, memberId: helper.id }, { actorMemberId: bob.id }),
      /不是它拉起的/,
    );
    // alice 可以杀自己的帮手
    const outcome = h.service.killMember(
      { teamId: h.teamId, memberId: helper.id },
      { actorMemberId: alice.id },
    );
    assert.equal(outcome.killed, true);
    assert.equal(outcome.memberName, 'alice-1');
    assert.equal(h.storage.getTeamMember(helper.id)!.state, 'killed');

    // 协调员可以杀任何人
    const bobKilled = h.service.killMember(
      { teamId: h.teamId, memberId: bob.id },
      { actorMemberId: h.storage.listTeamMembers(h.teamId).find((m) => m.role === 'coordinator')!.id },
    );
    assert.equal(bobKilled.killed, true);
  } finally {
    h.cleanup();
  }
});

test('kill：协调员不能被杀；已终止再杀返回 killed=false；副本清理钩子被调用', async () => {
  const released: string[] = [];
  const h = setup({
    runner: null,
    releaseWorkspace: (member) => {
      const path = `C:/mock-data/Mile90TeamWorkspaces/${member.name}`;
      released.push(path);
      return path;
    },
  });
  try {
    const coordinator = h.storage
      .listTeamMembers(h.teamId)
      .find((member) => member.role === 'coordinator')!;
    await assert.rejects(
      async () => h.service.killMember({ teamId: h.teamId, memberId: coordinator.id }),
      /协调员不能终止/,
    );

    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    const first = h.service.killMember({ teamId: h.teamId, memberId: alice.id });
    assert.equal(first.killed, true);
    assert.equal(first.releasedWorkspace, 'C:/mock-data/Mile90TeamWorkspaces/alice');
    assert.deepEqual(released, ['C:/mock-data/Mile90TeamWorkspaces/alice']);

    const again = h.service.killMember({ teamId: h.teamId, memberId: alice.id });
    assert.equal(again.killed, false, '已终止成员再杀不应报错也不应重复清理');
    assert.equal(released.length, 1, '副本只清理一次');
  } finally {
    h.cleanup();
  }
});

test('kill：被终止成员不再能被唤醒 / 热切 / 入上下文；指向它的定时器一并收敛', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    h.runner.releaseAll();
    await h.service.settle();

    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: 'alice',
      kind: 'once',
      durationSeconds: 60,
      cronExpr: null,
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: 'never',
      nextFireAt: new Date(h.clock.nowMs() + 60_000).toISOString(),
    });
    assert.equal(h.storage.listTeamTimers(h.teamId).length, 1);

    h.service.killMember({ teamId: h.teamId, memberId: alice.id });
    assert.equal(h.storage.listTeamTimers(h.teamId).length, 0, '目标已不在，定时器应收敛');
    assert.equal(h.service.resolveMemberContext(alice.sessionId), null, '终止成员不再有团队上下文');
    assert.throws(
      () => h.service.setMemberModel({ teamId: h.teamId, memberId: alice.id, modelId: 'm2' }),
      /已永久终止/,
    );
    assert.throws(
      () => h.service.wakeMember({ teamId: h.teamId, memberId: alice.id }),
      /已永久终止/,
    );
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 4. 热切模型保历史

test('model：热切只改下一轮模型，历史消息与花名册血缘一条不动', async () => {
  const h = setup();
  try {
    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: '干活' });
    h.runner.releaseAll();
    await h.service.settle();
    const messagesBefore = h.storage.listMessages(member.sessionId);
    assert.ok(messagesBefore.length > 0, '应有首轮历史');

    const updated = h.service.setMemberModel({
      teamId: h.teamId,
      memberId: member.id,
      modelId: 'deepseek-v4',
    });
    assert.equal(updated.modelId, 'deepseek-v4');
    assert.equal(h.storage.getSession(member.sessionId)!.modelId, 'deepseek-v4');
    assert.deepEqual(
      h.storage.listMessages(member.sessionId).map((message) => message.id),
      messagesBefore.map((message) => message.id),
      '热切不得改动历史',
    );

    // 下一轮真的用新模型：唤醒时把 modelId 透给运行器。
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice 再来一轮' });
    await Promise.resolve();
    assert.equal(h.runner.calls.at(-1)!.modelId, 'deepseek-v4');

    h.runner.releaseAll();
    await h.service.settle();
    // 回到继承：modelId 归 null，会话行同步。
    const back = h.service.setMemberModel({ teamId: h.teamId, memberId: member.id, modelId: null });
    assert.equal(back.modelId, null);
    assert.equal(h.storage.getSession(member.sessionId)!.modelId, null);
  } finally {
    h.cleanup();
  }
});

test('model：协调员不能热切；跨团队成员不能被本队热切', async () => {
  const h = setup({ runner: null });
  try {
    const coordinator = h.storage
      .listTeamMembers(h.teamId)
      .find((member) => member.role === 'coordinator')!;
    assert.throws(
      () => h.service.setMemberModel({ teamId: h.teamId, memberId: coordinator.id, modelId: 'x' }),
      /协调员/,
    );

    const other = h.storage.createSession({ title: '另一个协调会话', workspaceRoot: h.workspaceDir });
    const otherTeam = h.service.createTeam({ coordinatorSessionId: other.id, title: '另一队' });
    const stranger = await h.service.addMember({
      teamId: otherTeam.id,
      name: 'stranger',
      brief: 'x',
    });
    assert.throws(
      () => h.service.setMemberModel({ teamId: h.teamId, memberId: stranger.id, modelId: 'x' }),
      /不属于该团队/,
    );
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 5. 提问改写

test('提问：成员 ask_user_question 改写成 @coordinator 留言（带选项与背景），不直连用户', () => {
  const h = setup({ runner: null });
  try {
    const posted = h.service.postQuestion({
      teamId: h.teamId,
      memberName: 'alice',
      question: '登录要用 JWT 还是 session？',
      options: ['JWT（推荐）', 'session cookie'],
      context: '现有代码没有鉴权中间件',
    });
    assert.equal(posted.sender, 'alice');
    assert.ok(posted.mentions.includes('coordinator'));
    assert.match(posted.text, /需要你拍板/);
    assert.match(posted.text, /1\. JWT（推荐）/);
    assert.match(posted.text, /背景：现有代码没有鉴权中间件/);
    // 协调员是用户会话，服务不替用户开会话：这条留言不得触发任何一轮。
    assert.equal(h.runner.calls.length, 0);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 6. 崩溃收敛

test('崩溃恢复：库里 working 但无租约无在途 → 收敛 stopped 并留言可复活', async () => {
  const h = setup({ runner: null });
  try {
    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: '干活' });
    // 模拟崩溃：进程没了、租约没了、在途表也没了，但库里还是 working。
    // 用**新服务实例**表达「重启」：老实例的 inflight 表里还挂着那一轮，不构成崩溃现场。
    h.storage.setTeamMemberState(member.id, 'working');
    h.storage.releaseSessionLease({ sessionId: member.sessionId, leaseToken: 'none' });
    assert.equal(h.storage.getTeamMember(member.id)!.state, 'working');

    const restarted = new TeamService({
      storage: h.storage,
      clock: h.clock,
      scheduler: h.scheduler,
      runner: h.runner,
    });
    const result = restarted.recoverOnStartup();
    assert.equal(result.members, 1);
    assert.equal(h.storage.getTeamMember(member.id)!.state, 'stopped');
    const board = restarted.readBoard({ teamId: h.teamId });
    assert.ok(
      board.some((message) => message.text.includes('上次运行未正常收尾') && message.sender === 'system'),
      '应留下崩溃收敛的系统行',
    );

    // 收敛后发帖可复活
    restarted.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice 继续' });
    await Promise.resolve();
    assert.equal(h.storage.getTeamMember(member.id)!.state, 'working');
    h.runner.releaseAll();
    await restarted.settle();
  } finally {
    h.cleanup();
  }
});

test('崩溃恢复：有有效租约的 working 不误伤（别的进程真的在跑）', async () => {
  const h = setup({ runner: null });
  try {
    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: '干活' });
    h.storage.setTeamMemberState(member.id, 'working');
    h.storage.acquireSessionLease({
      sessionId: member.sessionId,
      holderProcessId: 'proc_other',
      leaseToken: 'lease_1',
      ttlMs: 120_000,
    });

    const result = h.service.recoverOnStartup();
    assert.equal(result.members, 0, '有有效租约说明别处真在跑，不能收敛');
    assert.equal(h.storage.getTeamMember(member.id)!.state, 'working');
    h.storage.releaseSessionLease({ sessionId: member.sessionId, leaseToken: 'lease_1' });
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 7. 软提醒

test('软提醒：running>8 或总数>12 时提醒一次，不拦不封顶', async () => {
  const h = setup({
    runner: null,
    softLimits: { maxRunning: 5, maxMembers: 2 },
  });
  try {
    await h.service.addMember({ teamId: h.teamId, name: 'a1', brief: '1' });
    await h.service.addMember({ teamId: h.teamId, name: 'a2', brief: '2' });
    const before = h.service
      .readBoard({ teamId: h.teamId })
      .filter((message) => message.text.includes('提醒：当前同时运行'));
    assert.equal(before.length, 0, '未越线不提醒');

    await h.service.addMember({ teamId: h.teamId, name: 'a3', brief: '3' });
    const after = h.service
      .readBoard({ teamId: h.teamId })
      .filter((message) => message.text.includes('提醒：当前同时运行'));
    assert.equal(after.length, 1, '越线提醒一次');
    assert.match(after[0]!.text, /不拦你/);

    await h.service.addMember({ teamId: h.teamId, name: 'a4', brief: '4' });
    await h.service.addMember({ teamId: h.teamId, name: 'a5', brief: '5' });
    const repeated = h.service
      .readBoard({ teamId: h.teamId })
      .filter((message) => message.text.includes('提醒：当前同时运行'));
    assert.equal(repeated.length, 1, '同一段连续越线不刷屏');
    assert.equal(h.storage.listTeamMembers(h.teamId).length, 6, '只提醒，不拦新增');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 8. 叙述者防抖

test('叙述者：静默 20 秒才醒（逐帖重置计时器），总览由宿主代写入库', async () => {
  const h = setup({
    runner: null,
    narrator: { enabled: true, silentMs: 20_000, backlog: 10 },
  });
  try {
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '第一条' });
    assert.equal(h.scheduler.live().filter((entry) => entry.delayMs === 20_000).length, 1);
    const head = h.service.boardHead(h.teamId);
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '第二条' });
    const debounceTimers = h.scheduler.live().filter((entry) => entry.delayMs === 20_000);
    assert.equal(debounceTimers.length, 1, '连续发帖不叠加计时器（防抖，不逐帖空转）');

    // 真正安静 20 秒：刷一次总览。
    h.scheduler.flushWithin(20_000);
    const view = h.service.getView(h.teamId);
    assert.ok(view, '总览应已落库');
    assert.equal(view.asOfSeq, head + 1);
    const parsed = JSON.parse(view.viewJson!) as { headline: string; asOfSeq: number };
    assert.match(parsed.headline, /测试队/);
    assert.equal(parsed.asOfSeq, head + 1);
  } finally {
    h.cleanup();
  }
});

test('叙述者：积压 ≥10 帖立刻刷（不等静默），且不叫醒协调员', async () => {
  const h = setup({
    runner: null,
    narrator: { enabled: true, silentMs: 20_000, backlog: 10 },
  });
  try {
    for (let index = 1; index <= 10; index += 1) {
      h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: `消息 ${index}` });
    }
    // 关键断言：**一次定时器都没触发过**（下面还挂着一个 20s 防抖），总览却已经有内容了。
    const view = h.service.getView(h.teamId);
    assert.ok(view, '积压到阈值应立刻落一份总览，不等静默期');
    assert.ok(view.asOfSeq >= 9, `总览游标应推进到积压点，实际 ${view.asOfSeq}`);
    assert.equal(
      h.scheduler.live().filter((entry) => entry.delayMs === 20_000).length,
      1,
      '最后一条留言把状态带回防抖（说明前一次是积压触发的，不是计时器）',
    );
    assert.equal(h.runner.calls.length, 0, '没有叙述者成员时不空转、不叫醒协调员');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 9. 定时器恢复

test('定时器：once 到点唤醒目标成员并终结；重启巡检按 nextFireAt 重挂', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    h.runner.releaseAll();
    await h.service.settle();
    const callsBefore = h.runner.calls.length;

    const nextFireAt = new Date(h.clock.nowMs() + 5_000).toISOString();
    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: 'alice',
      kind: 'once',
      durationSeconds: 5,
      cronExpr: null,
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: 'never',
      nextFireAt,
    });
    assert.equal(h.storage.listTeamTimers(h.teamId)[0]!.nextFireAt, nextFireAt);

    // 时钟推进到点：巡检兑现一次。
    h.clock.advanceMs(6_000);
    const { fired } = h.service.sweepTimers();
    assert.equal(fired, 1);
    assert.equal(h.runner.calls.length, callsBefore + 1, '应唤醒成员再起一轮');
    const timerAfter = h.storage.listTeamTimers(h.teamId)[0]!;
    assert.equal(timerAfter.nextFireAt, null, 'once 触发后终结');
    assert.equal(timerAfter.firedCount, 1);
    h.runner.releaseAll();
    await h.service.settle();
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'waiting');
  } finally {
    h.cleanup();
  }
});

test('定时器：cron 到点按表达式续排，达到 maxIterations 后终结（记录保留）', () => {
  const h = setup({ runner: null });
  try {
    // 每分钟一次，最多 2 次。
    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: null,
      kind: 'cron',
      durationSeconds: null,
      cronExpr: '* * * * *',
      maxIterations: 2,
      isDaemon: true,
      exactTiming: false,
      timerCondition: null,
      nextFireAt: new Date(h.clock.nowMs() + 1_000).toISOString(),
    });
    h.clock.advanceMs(2_000);
    h.service.sweepTimers();
    const afterFirst = h.storage.listTeamTimers(h.teamId)[0]!;
    assert.equal(afterFirst.firedCount, 1);
    assert.ok(afterFirst.nextFireAt, '未达上限应续排');

    h.clock.advanceMs(120_000);
    h.service.sweepTimers();
    const afterSecond = h.storage.listTeamTimers(h.teamId)[0]!;
    assert.equal(afterSecond.firedCount, 2);
    assert.equal(afterSecond.nextFireAt, null, '达到 maxIterations 终结');
    assert.equal(h.storage.listTeamTimers(h.teamId).length, 1, '终结只清 nextFireAt，记录保留');
  } finally {
    h.cleanup();
  }
});

test('定时器：目标已终止时收敛删除，不反复报错', async () => {
  const h = setup({ runner: null });
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: 'alice',
      kind: 'once',
      durationSeconds: 1,
      cronExpr: null,
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: 'never',
      nextFireAt: new Date(h.clock.nowMs() + 1_000).toISOString(),
    });
    // 绕过 kill 的定时器清理，直接置 killed，模拟「先杀后到点」的竞态。
    h.storage.setTeamMemberState(alice.id, 'killed');
    h.clock.advanceMs(2_000);
    h.service.sweepTimers();
    assert.equal(h.storage.listTeamTimers(h.teamId).length, 0, '目标已终止应删除定时器');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 10. 留言路由与解析

test('@mention 解析：@名/@all/@#频道，频道不当收件人；组寻址 @alice 覆盖 alice-1', () => {
  assert.deepEqual(parseMentions('@alice @bob 你们看下'), {
    mentions: ['alice', 'bob'],
    channel: null,
  });
  assert.deepEqual(parseMentions('@#review 请复核 @alice，谢谢！'), {
    mentions: ['alice'],
    channel: 'review',
  });
  assert.deepEqual(parseMentions('@all 全员注意'), { mentions: ['all'], channel: null });
  assert.deepEqual(parseMentions('没有提任何人'), { mentions: [], channel: null });

  assert.equal(mentionTargetsName(['alice'], 'alice'), true);
  assert.equal(mentionTargetsName(['alice'], 'alice-2'), true, '组寻址：@alice 叫整组');
  assert.equal(mentionTargetsName(['alice-1'], 'alice-2'), false);
  assert.equal(mentionTargetsName(['all'], 'anyone'), true);
});

test('路由：@all 叫醒全队（不含发送者/已终止/协调员）；私聊只叫收件人', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    const bob = await h.service.addMember({ teamId: h.teamId, name: 'bob', brief: 'b' });
    h.runner.releaseAll();
    await h.service.settle();
    const callsBefore = h.runner.calls.length;

    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@all 集合' });
    await Promise.resolve();
    assert.equal(h.runner.calls.length, callsBefore + 2, '@all 应叫醒两名执行员');
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'working');
    assert.equal(h.storage.getTeamMember(bob.id)!.state, 'working');
    h.runner.releaseAll();
    await h.service.settle();

    const beforeDm = h.runner.calls.length;
    h.service.postMessage({
      teamId: h.teamId,
      sender: 'alice',
      text: '私下问一句',
      dmTo: 'bob',
    });
    await Promise.resolve();
    assert.equal(h.runner.calls.length, beforeDm + 1, '私聊只叫收件人');
    assert.equal(h.runner.calls.at(-1)!.sessionId, bob.sessionId);
    h.runner.releaseAll();
    await h.service.settle();
  } finally {
    h.cleanup();
  }
});

test('路由：@#频道 + channel 落库校验；不存在的频道如实报错', async () => {
  const h = setup({ runner: null });
  try {
    h.service.createChannel({
      teamId: h.teamId,
      name: 'review',
      members: [],
      createdBy: 'coordinator',
    });
    const message = h.service.postMessage({
      teamId: h.teamId,
      sender: 'coordinator',
      text: '@#review 提单复核',
    });
    assert.equal(message.channel, 'review');
    assert.deepEqual(message.mentions, []);

    assert.throws(
      () => h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '正文', channel: 'nope' }),
      /频道「nope」不存在/,
    );
  } finally {
    h.cleanup();
  }
});

test('状态快照：花名册含协调员、板头正确、token 用量按 session join 聚合（无金额字段）', async () => {
  const h = setup({ runner: null });
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    // 用量行必须挂在真实轮次上（存储层校验 turn 归属）：先造两轮再入账。
    const aliceTurn = h.storage.createTurn({
      id: 'turn_alice_1',
      sessionId: alice.sessionId,
      providerId: 'p1',
      modelId: 'm1',
    });
    const aliceTurn2 = h.storage.createTurn({
      id: 'turn_alice_2',
      sessionId: alice.sessionId,
      providerId: 'p1',
      modelId: 'm1',
    });
    const coordinatorTurn = h.storage.createTurn({
      id: 'turn_coord_1',
      sessionId: h.coordinatorSessionId,
      providerId: 'p1',
      modelId: 'm1',
    });
    h.storage.upsertUsageRecord(usageRecord(alice.sessionId, aliceTurn.id));
    h.storage.upsertUsageRecord(
      usageRecord(alice.sessionId, aliceTurn2.id, {
        callId: 'call_2',
        totalTokens: 80,
        inputTokens: 50,
      }),
    );
    h.storage.upsertUsageRecord(
      usageRecord(h.coordinatorSessionId, coordinatorTurn.id, { totalTokens: 30 }),
    );

    const status = h.service.getStatus(h.teamId);
    assert.ok(status.members.some((member) => member.role === 'coordinator'), '花名册含协调员');
    assert.equal(status.boardHeadSeq, h.service.boardHead(h.teamId));
    const aliceUsage = status.memberUsage.find((usage) => usage.memberId === alice.id)!;
    assert.equal(aliceUsage.callCount, 2);
    assert.equal(aliceUsage.totalTokens, 200);
    assert.equal(status.totalUsage.totalTokens, 230, '团队合计含协调员');
    assert.equal('cost' in aliceUsage, false, '放弃计价：不得出现任何金额字段');
  } finally {
    h.cleanup();
  }
});

test('成员上下文：成员会话可解析、普通会话/已归档团队为 null；系统提示不含内部术语泄漏', async () => {
  const h = setup({ runner: null });
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    const context = h.service.resolveMemberContext(alice.sessionId);
    assert.ok(context);
    assert.equal(context.memberName, 'alice');
    assert.equal(context.teamId, h.teamId);
    assert.equal(context.role, 'executor');
    assert.equal(h.service.resolveMemberContext(h.coordinatorSessionId)!.role, 'coordinator');
    const stranger = h.storage.createSession({ title: 'x', workspaceRoot: h.workspaceDir });
    assert.equal(h.service.resolveMemberContext(stranger.id), null);

    h.service.disbandTeam(h.teamId);
    assert.equal(h.service.resolveMemberContext(alice.sessionId), null, '归档团队不再暴露团队能力');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 11. 全队只读 / 关闭写开关

test('全队只读：状态变更即时反映到成员上下文（工具层据此硬拒写）', async () => {
  const h = setup({ runner: null });
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    assert.equal(h.service.resolveMemberContext(alice.sessionId)!.teamReadonly, false);
    h.service.setTeamReadonly(h.teamId, true);
    assert.equal(h.service.resolveMemberContext(alice.sessionId)!.teamReadonly, true);
    h.service.setTeamReadonly(h.teamId, false);
    assert.equal(h.service.resolveMemberContext(alice.sessionId)!.teamReadonly, false);
  } finally {
    h.cleanup();
  }
});

test('事件出口：留言与成员状态变更广播；监听器抛错不影响业务', async () => {
  const ctx = createIsolatedTestContext('jsll-team-events-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const events: string[] = [];
  let explode = false;
  const service = new TeamService({
    storage,
    clock,
    scheduler: fakeScheduler(),
    onEvent: (event) => {
      events.push(event.type);
      if (explode) throw new Error('listener boom');
    },
  });
  try {
    const coordinator = storage.createSession({ title: 'c', workspaceRoot: ctx.workspaceDir });
    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '事件队' });
    explode = true;
    const posted = service.postMessage({ teamId: team.id, sender: 'coordinator', text: '正文' });
    assert.equal(posted.sender, 'coordinator');
    assert.ok(events.includes('board.message'));
    assert.ok(events.includes('team.readonly') === false);
    service.setTeamReadonly(team.id, true);
    assert.ok(events.includes('team.readonly'));
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('add：没有运行器时只入册不叫（状态留 waiting，不假称 working）', async () => {
  const h = setup({ runner: null });
  try {
    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    assert.equal(member.state, 'waiting');
    assert.throws(() => h.service.wakeMember({ teamId: h.teamId, memberId: member.id }), /宿主未接入/);
  } finally {
    h.cleanup();
  }
});

test('wake：运行器抛错时成员收敛 stopped 并留系统行（不静默）', async () => {
  const h = setup();
  try {
    h.runner.failNextWith = new Error('供应商 500');
    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    await h.service.settle();
    assert.equal(h.storage.getTeamMember(member.id)!.state, 'stopped');
    const board = h.service.readBoard({ teamId: h.teamId });
    assert.ok(
      board.some((message) => message.text.includes('唤醒成员「alice」失败') && message.text.includes('供应商 500')),
    );
  } finally {
    h.cleanup();
  }
});

test('resolveMemberContext：团队留言 kind/dm 与正文不被当作消息类型枚举之外的输入', async () => {
  // 存储层 kind CHECK 的有效性护栏（kind 只能是 post/system/dm）。
  const h = setup({ runner: null });
  try {
    const message = h.service.postMessage({
      teamId: h.teamId,
      sender: 'coordinator',
      text: '普通留言',
    });
    const kinds: TeamMessageKind[] = ['post', 'system', 'dm'];
    assert.ok(kinds.includes(message.kind));
    assert.equal(message.kind, 'post');
  } finally {
    h.cleanup();
  }
});

test('软提醒与 kill：kill 掉的成员不再计入在册人数', async () => {
  const h = setup({ runner: null, softLimits: { maxRunning: 10, maxMembers: 1 } });
  try {
    const a = await h.service.addMember({ teamId: h.teamId, name: 'a1', brief: '1' });
    await h.service.addMember({ teamId: h.teamId, name: 'a2', brief: '2' });
    const reminded = h.service
      .readBoard({ teamId: h.teamId })
      .filter((message) => message.text.includes('提醒：当前同时运行'));
    assert.equal(reminded.length, 1);

    h.service.killMember({ teamId: h.teamId, memberId: a.id });
    // 收敛后重新越线应能再提醒一次（软提醒按段重置，不是永久闭嘴）。
    await h.service.addMember({ teamId: h.teamId, name: 'a3', brief: '3' });
    const after = h.service
      .readBoard({ teamId: h.teamId })
      .filter((message) => message.text.includes('提醒：当前同时运行'));
    assert.equal(after.length, 2);
  } finally {
    h.cleanup();
  }
});

test('disbandTeam：归档留痕、在跑成员收敛 stopped、定时器清空', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: 'alice',
      kind: 'once',
      durationSeconds: 30,
      cronExpr: null,
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: 'never',
      nextFireAt: new Date(h.clock.nowMs() + 30_000).toISOString(),
    });

    const archived = h.service.disbandTeam(h.teamId);
    assert.ok(archived.archivedAt);
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'stopped');
    assert.equal(h.storage.listTeamTimers(h.teamId).length, 0);
    assert.ok(h.runner.cancellations.includes(alice.sessionId));
    assert.ok(
      h.service.readBoard({ teamId: h.teamId }).some((message) => message.text.includes('已解散归档')),
    );
    assert.throws(
      () => h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: 'x' }),
      /已归档/,
    );
    h.runner.releaseAll();
    await h.service.settle();
  } finally {
    h.cleanup();
  }
});

test('监哨默认关：sweepMonitor 不动作；开启后收敛「假 working」并发帖 @协调员', async () => {
  const h = setup({ runner: null, monitor: { enabled: false } });
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    h.storage.setTeamMemberState(alice.id, 'working');
    assert.deepEqual(h.service.sweepMonitor(), { alerts: 0 }, '默认关：不巡检');
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'working');

    h.service.setMonitorEnabled(true);
    assert.equal(h.service.sweepMonitor().alerts, 1);
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'stopped');
    assert.ok(
      h.service
        .readBoard({ teamId: h.teamId })
        .some((message) => message.text.includes('监哨发现') && message.sender === 'system'),
    );
  } finally {
    h.cleanup();
  }
});

test('票根：叙述者偏好与自定义页由宿主代写入库（不经模型工具写盘）', async () => {
  const h = setup({ runner: null });
  try {
    const prefs = h.service.saveNarratorPrefs(h.teamId, '- 喜欢短句报告\n- 风险优先');
    assert.match(prefs.prefsMd!, /风险优先/);
    const html = h.service.saveNarratorHtml(h.teamId, '<div>总览</div>');
    assert.equal(html.viewHtml, '<div>总览</div>');
    // 坏 JSON / 超限由存储层拒写，服务不吞掉错误。
    assert.throws(() => h.storage.saveTeamView({ teamId: h.teamId, viewJson: '{bad' }), /合法 JSON/);
    assert.equal(h.service.getView(h.teamId)!.viewJson, null, '坏 JSON 拒写后保留原值');
  } finally {
    h.cleanup();
  }
});

test('计时器句柄：kill/解散后不再留活定时器（不泄漏 setTimeout）', async () => {
  const h = setup({ runner: null });
  try {
    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: null,
      kind: 'once',
      durationSeconds: 60,
      cronExpr: null,
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: 'never',
      nextFireAt: new Date(h.clock.nowMs() + 60_000).toISOString(),
    });
    assert.equal(h.scheduler.live().length, 1);
    h.service.disbandTeam(h.teamId);
    assert.equal(h.scheduler.live().length, 0, '解散后定时器句柄必须清干净');
  } finally {
    h.cleanup();
  }
});

test('拒绝路径：空 brief / 非法角色 / 非本队成员 / 已归档团队都如实报错', async () => {
  const h = setup({ runner: null });
  try {
    await assert.rejects(
      async () => h.service.addMember({ teamId: h.teamId, name: 'x', brief: '   ' }),
      /brief/,
    );
    await assert.rejects(
      async () =>
        h.service.addMember({ teamId: h.teamId, name: 'y', brief: 'b', role: 'coordinator' }),
      /不能拉第二个协调员/,
    );
    await assert.rejects(
      async () => h.service.addMember({ teamId: h.teamId, name: 'has space', brief: 'b' }),
      /不能包含空格/,
    );
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    assert.throws(
      () => h.service.parkMember({ teamId: 'team_nope', memberId: alice.id, since: 0, mentionsOnly: true }),
      /不属于该团队/,
    );
    assert.throws(() => h.service.getStatus('team_nope'), /Team/);
  } finally {
    h.cleanup();
  }
});

test('孤儿收敛：删协调会话后级联清理，成员子会话被巡检软删（历史可回查）', async () => {
  const h = setup({ runner: null });
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    // 删协调会话：teams/team_members 走 CASCADE；成员子会话不挂外键，会成为孤儿会话。
    h.storage.deleteSession(h.coordinatorSessionId, true);
    assert.equal(h.storage.getTeam(h.teamId), null, '团队本体应被级联清掉');
    assert.equal(h.storage.getTeamMember(alice.id), null, '花名册应被级联清掉');
    // 成员子会话仍在库里，但团队上下文必须解析不出（不能让孤儿会话继续用团队工具）。
    assert.equal(h.service.resolveMemberContext(alice.sessionId), null);
    assert.equal(h.storage.getSession(alice.sessionId)?.kind, 'member');
    assert.equal(h.storage.getSession(alice.sessionId)?.deletedAt, null, '巡检前还没被软删');

    const restarted = new TeamService({
      storage: h.storage,
      clock: h.clock,
      scheduler: h.scheduler,
      runner: h.runner,
    });
    const result = restarted.recoverOnStartup();
    assert.equal(result.orphans, 1, '应认出 1 个孤儿成员会话');
    const orphan = h.storage.getSession(alice.sessionId)!;
    assert.ok(orphan.deletedAt, '孤儿会话应被软删（可恢复、历史用量保留）');
    // 软删不销毁历史：会话行与用量表都还在。
    assert.equal(h.storage.getSession(alice.sessionId)?.kind, 'member');
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 12. 成员身份提示与私聊可见性

test('成员身份提示：成员会话拿到「我是谁/往哪发/别直接问用户」，普通会话为 null', async () => {
  const h = setup({ runner: null });
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    const text = h.service.describeMemberContext(alice.sessionId);
    assert.ok(text, '成员会话必须有身份提示');
    assert.match(text!, /你在这个团队里的身份/);
    assert.match(text!, /团队：测试队/);
    assert.match(text!, /你的名字：alice/);
    assert.match(text!, /角色：执行员/);
    assert.match(text!, /留言板是主通道/, '必须教它发到留言板而不是直接聊天');
    assert.match(text!, /post_message @协调员/, '必须教它提问走汇总而不是直连用户');
    assert.match(text!, /team_wait/, '必须教它睡下而不是轮询');

    const stranger = h.storage.createSession({ title: '普通', workspaceRoot: h.workspaceDir });
    assert.equal(h.service.describeMemberContext(stranger.id), null, '普通会话零注入');

    // U4-B 接缝（#249②）：inherit 成员共用协调工作区、没有分支可合，
    // 职责文案不得含「独立副本要提交」指引（否则是无效指令，还让它以为自己漏了一步）。
    // 文案本体归 tools-provider（buildTeamMemberContextText），这里钉的是内核组装缝
    // 真的把 workspaceMode 传过去了——漏传时此断言会红。
    assert.equal(text!.includes('独立副本'), false, 'inherit 成员不该看到提交指引');

    // asTurnHooks 是解构安全的方法绑定（直接传 this 会丢 this）。
    const hooks = h.service.asTurnHooks();
    assert.equal(hooks.describeMemberContext(alice.sessionId), text);
    assert.equal(hooks.consumeParkRequest(alice.sessionId), false);
  } finally {
    h.cleanup();
  }
});

test('私聊可见性：dm 只对收发双方与协调员/叙述者/监哨可见；执行员彼此不可见', async () => {
  const h = setup({ runner: null });
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    const bob = await h.service.addMember({ teamId: h.teamId, name: 'bob', brief: 'b' });
    const sent = h.service.postMessage({
      teamId: h.teamId,
      sender: 'alice',
      text: '私下问 bob',
      dmTo: 'bob',
    });
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '公开消息' });

    const aliceCtx = h.service.resolveMemberContext(alice.sessionId)!;
    const bobCtx = h.service.resolveMemberContext(bob.sessionId)!;
    const coordinatorCtx = h.service.resolveMemberContext(h.coordinatorSessionId)!;

    const aliceView = h.service.readBoardAs(aliceCtx, { teamId: h.teamId });
    assert.ok(aliceView.some((message) => message.seq === sent.seq), '发送者能读自己的私聊');
    const bobView = h.service.readBoardAs(bobCtx, { teamId: h.teamId });
    assert.ok(bobView.some((message) => message.seq === sent.seq), '收件人能读发给自己的私聊');
    const coordinatorView = h.service.readBoardAs(coordinatorCtx, { teamId: h.teamId });
    assert.ok(coordinatorView.some((message) => message.seq === sent.seq), '协调员看全量（要对用户汇总）');
    assert.ok(
      coordinatorView.some((message) => message.text === '公开消息'),
      '公开消息对所有人可见',
    );

    // 第三个执行员：既不是发送者也不是收件人，看不到这条私聊。
    const carol = await h.service.addMember({ teamId: h.teamId, name: 'carol', brief: 'c' });
    const carolCtx = h.service.resolveMemberContext(carol.sessionId)!;
    const carolView = h.service.readBoardAs(carolCtx, { teamId: h.teamId });
    assert.equal(
      carolView.some((message) => message.seq === sent.seq),
      false,
      '无关执行员不得读到别人的私聊',
    );
    assert.ok(carolView.some((message) => message.text === '公开消息'), '公开消息仍可见');

    // 端口实现（无查看者身份）走 fail-closed：一律不含 dm。
    const portView = h.service.readBoard({ teamId: h.teamId });
    assert.equal(portView.some((message) => message.kind === 'dm'), false, '无查看者时不漏私聊');

    // 宿主/用户视角（viewer=null）看全量。
    assert.ok(h.service.readBoardAs(null, { teamId: h.teamId }).some((m) => m.seq === sent.seq));
  } finally {
    h.cleanup();
  }
});

test('唤醒提示不得泄漏他人私聊（睡着的人被叫醒时也只看到自己能看的）', async () => {
  const h = setup();
  try {
    await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    const bob = await h.service.addMember({ teamId: h.teamId, name: 'bob', brief: 'b' });
    h.runner.releaseAll();
    await h.service.settle();

    // 协调员与 alice 的私聊（bob 不该看到），随后公开 @bob。
    h.service.postMessage({
      teamId: h.teamId,
      sender: 'coordinator',
      text: '给 alice 的悄悄话 SECRET_TOKEN',
      dmTo: 'alice',
    });
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@bob 开工' });
    await Promise.resolve();

    const bobPrompt = h.runner.calls.filter((call) => call.sessionId === bob.sessionId).at(-1)!.text;
    assert.equal(bobPrompt.includes('SECRET_TOKEN'), false, 'bob 的唤醒提示不得含别人的私聊');
    assert.match(bobPrompt, /开工/, '但公开留言必须带上');

    h.runner.releaseAll();
    await h.service.settle();
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------- 13. timer_condition / daemon / exact / stopAll / @all 系统角色

test('timer_condition：once 定时器在 condition=any 的新留言到达时被取消（不再到点触发）', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    h.runner.releaseAll();
    await h.service.settle();
    const callsBefore = h.runner.calls.length;

    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: 'alice',
      kind: 'once',
      durationSeconds: 30,
      cronExpr: null,
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: 'any',
      nextFireAt: new Date(h.clock.nowMs() + 30_000).toISOString(),
    });
    assert.equal(h.storage.listTeamTimers(h.teamId).length, 1);

    // 来一条公开留言：any 命中 → 定时器取消。
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice 不用等了，直接做' });
    assert.equal(h.storage.listTeamTimers(h.teamId).length, 0, 'any 命中应删除定时器');
    assert.ok(
      h.service
        .readBoardAs(h.service.resolveMemberContext(h.coordinatorSessionId), { teamId: h.teamId })
        .some((message) => message.text.includes('按取消条件「any」取消')),
      '应留言说明取消原因',
    );

    // 到点也不该再触发。
    h.clock.advanceMs(60_000);
    assert.equal(h.service.sweepTimers().fired, 0);
    assert.equal(h.runner.calls.length, callsBefore + 1, '只有发帖唤醒那一次，定时器没触发');
    h.runner.releaseAll();
    await h.service.settle();
    void alice;
  } finally {
    h.cleanup();
  }
});

test('timer_condition：按成员名取消——只有该成员发帖或被点名才取消；never 永不取消', async () => {
  const h = setup({ runner: null });
  try {
    await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    await h.service.addMember({ teamId: h.teamId, name: 'bob', brief: 'b' });
    const fireAt = new Date(h.clock.nowMs() + 30_000).toISOString();
    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: 'alice',
      kind: 'once',
      durationSeconds: 30,
      cronExpr: null,
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: 'alice',
      nextFireAt: fireAt,
    });
    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: 'alice',
      kind: 'once',
      durationSeconds: 40,
      cronExpr: null,
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: 'never',
      nextFireAt: new Date(h.clock.nowMs() + 40_000).toISOString(),
    });
    assert.equal(h.storage.listTeamTimers(h.teamId).length, 2);

    // bob 发帖：不命中 alice，也不影响 never。
    h.service.postMessage({ teamId: h.teamId, sender: 'bob', text: '@coordinator 我这边完了' });
    assert.equal(h.storage.listTeamTimers(h.teamId).length, 2, 'bob 不是取消条件，不该被取消');

    // alice 被点名（协调员发帖 @alice）：命中。
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice 收到请回' });
    const remaining = h.storage.listTeamTimers(h.teamId);
    assert.equal(remaining.length, 1, '只有 condition=alice 的定时器取消');
    assert.equal(remaining[0]!.timerCondition, 'never', 'never 的那个必须还在');
  } finally {
    h.cleanup();
  }
});

test('cron：一律按表达式续排，终结只由 maxIterations 决定（isDaemon 不决定续不续排）', () => {
  const h = setup({ runner: null });
  try {
    // 复核 #76 纠正过的语义：isDaemon 是「任务收口后是否继续」，不是「周期性还是一发」。
    // 若拿它当「非 daemon 只响一次」，最常用的「每天早九点提醒」会只响一天就静默失效。
    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: null,
      kind: 'cron',
      durationSeconds: null,
      cronExpr: '* * * * *',
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: null,
      nextFireAt: new Date(h.clock.nowMs() + 1_000).toISOString(),
    });
    h.clock.advanceMs(2_000);
    h.service.sweepTimers();
    const nonDaemon = h.storage.listTeamTimers(h.teamId)[0]!;
    assert.equal(nonDaemon.firedCount, 1);
    assert.ok(nonDaemon.nextFireAt, '非 daemon 的 cron 仍按表达式续排（不是哑炮）');

    // 不给 maxIterations 就持续续排：模拟连续三天各触发一次，每次都有下一次。
    for (let round = 2; round <= 4; round += 1) {
      h.clock.advanceMs(60_000);
      h.service.sweepTimers();
      const timer = h.storage.listTeamTimers(h.teamId)[0]!;
      assert.equal(timer.firedCount, round);
      assert.ok(timer.nextFireAt, `第 ${round} 次后仍应续排`);
    }
  } finally {
    h.cleanup();
  }
});

test('jitter：exactTiming 不抖动、非 exact 的 cron 有确定性抖动；once 一律不加抖动', () => {
  const h = setup({ runner: null });
  try {
    const base = h.clock.nowMs();
    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: null,
      kind: 'cron',
      durationSeconds: null,
      cronExpr: '*/5 * * * *',
      maxIterations: 5,
      isDaemon: true,
      exactTiming: true,
      timerCondition: null,
      nextFireAt: new Date(base + 10_000).toISOString(),
    });
    assert.equal(h.scheduler.live().at(-1)!.delayMs, 10_000, 'exactTiming：延迟精确等于到期时间');

    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: null,
      kind: 'cron',
      durationSeconds: null,
      cronExpr: '*/7 * * * *',
      maxIterations: 5,
      isDaemon: true,
      exactTiming: false,
      timerCondition: null,
      nextFireAt: new Date(base + 10_000).toISOString(),
    });
    const jittered = h.scheduler.live().at(-1)!;
    assert.ok(jittered.delayMs >= 10_000, '非 exact：只往后加抖动，绝不提前触发');
    assert.ok(jittered.delayMs < 11_000, '抖动上限 999ms');

    // once 是「N 秒后叫醒我」：抖动不会打散任何负载，只会让「5 秒后」变成「5.7 秒后」。
    h.service.scheduleTimer({
      teamId: h.teamId,
      targetMemberId: null,
      kind: 'once',
      durationSeconds: 5,
      cronExpr: null,
      maxIterations: null,
      isDaemon: false,
      exactTiming: false,
      timerCondition: 'never',
      nextFireAt: new Date(base + 5_000).toISOString(),
    });
    assert.equal(h.scheduler.live().at(-1)!.delayMs, 5_000, 'once 不得抖动');
  } finally {
    h.cleanup();
  }
});

test('stopAll：遍历真中断、置 stopped、可复活；协调员与已终止跳过；全员已 stopped 再急停不刷无意义系统消息', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    const bob = await h.service.addMember({ teamId: h.teamId, name: 'bob', brief: 'b' });
    const carol = await h.service.addMember({ teamId: h.teamId, name: 'carol', brief: 'c' });
    h.runner.releaseAll();
    await h.service.settle();
    // 只把 alice / bob 拉起来干活，carol 保持睡下。
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice @bob 开干' });
    await Promise.resolve();
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'working');
    assert.equal(h.storage.getTeamMember(bob.id)!.state, 'working');
    assert.equal(h.storage.getTeamMember(carol.id)!.state, 'waiting');

    const before = h.runner.cancellations.length;
    const result = h.service.stopAll(h.teamId);
    assert.equal(result.stopped, 2, '只有真在跑的两个算 stop');
    assert.equal(h.runner.cancellations.length, before + 3, '三个成员子会话都被 cancel（含已睡下的也不留租约）');
    for (const member of [alice, bob, carol]) {
      assert.equal(h.storage.getTeamMember(member.id)!.state, 'stopped');
    }
    // 协调员不能被动：用户会话由用户自己掌控。
    const coordinator = h.storage
      .listTeamMembers(h.teamId)
      .find((member) => member.role === 'coordinator')!;
    assert.equal(
      h.runner.cancellations.includes(coordinator.sessionId),
      false,
      '不得 cancel 协调会话',
    );

    // 可复活：留言就能叫回来。
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice 继续' });
    await Promise.resolve();
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'working');
    h.runner.releaseAll();
    await h.service.settle();

    // 全员已 stopped 后再次急停：stopped=0 且无状态变化，不刷无意义系统消息。
    h.service.stopAll(h.teamId);
    const msgsBeforeNoop = h.storage.readTeamMessages(h.teamId, { since: 0, limit: 100 });
    const again = h.service.stopAll(h.teamId);
    assert.equal(again.stopped, 0);
    const msgsAfterNoop = h.storage.readTeamMessages(h.teamId, { since: 0, limit: 100 });
    assert.equal(msgsAfterNoop.length, msgsBeforeNoop.length);
  } finally {
    h.cleanup();
  }
});

test('@all 不唤醒叙述者/监哨（防抖不被广播架空），但 @名字 仍可精确唤醒', async () => {
  const h = setup({ narrator: { enabled: false } });
  try {
    // 系统角色就是普通成员行，只是 role 不同（建队模板的装配在切片 7 复用这条路径）。
    const narrator = await h.service.addMember({
      teamId: h.teamId,
      name: 'narrator',
      brief: '维护总览',
      role: 'narrator',
    });
    const monitor = await h.service.addMember({
      teamId: h.teamId,
      name: 'monitor',
      brief: '盯异常',
      role: 'monitor',
    });
    await h.service.addMember({ teamId: h.teamId, name: 'worker', brief: '干活' });
    h.runner.releaseAll();
    await h.service.settle();

    const callsBefore = h.runner.calls.length;
    const narrationsAt = h.runner.calls.length;
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@all 集合' });
    await Promise.resolve();

    const wokenSessions = h.runner.calls.slice(callsBefore);
    assert.equal(wokenSessions.length, 1, '@all 只叫醒执行员，不碰叙述者/监哨');
    const wokenMember = h.storage
      .listTeamMembers(h.teamId)
      .find((member) => member.sessionId === wokenSessions[0]!.sessionId)!;
    assert.equal(wokenMember.role, 'executor', '被叫醒的必须是执行员');
    assert.equal(h.storage.getTeamMember(narrator.id)!.state, 'waiting', '叙述者仍是睡下（防抖未被架空）');
    assert.equal(h.storage.getTeamMember(monitor.id)!.state, 'waiting', '监哨仍是睡下');
    h.runner.releaseAll();
    await h.service.settle();

    // 精确点名仍然能叫醒它们（真要它立刻动作时用 @名字）。
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@narrator 刷一次总览' });
    await Promise.resolve();
    assert.equal(h.storage.getTeamMember(narrator.id)!.state, 'working', '@名字 可精确唤醒叙述者');
    assert.equal(h.runner.calls.length, narrationsAt + 2);
    h.runner.releaseAll();
    await h.service.settle();
  } finally {
    h.cleanup();
  }
});

test('add：契约字段 spawnedByMemberId 也生效（工具层走这条，不依赖第二参）', async () => {
  const h = setup({ runner: null });
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    // 工具层只按契约字段传，服务必须认——否则执行员自拉的帮手血缘恒为 null，谁都管不了。
    const helper = await h.service.addMember({
      teamId: h.teamId,
      name: 'alice-1',
      brief: '帮 alice',
      spawnedByMemberId: alice.id,
    });
    assert.equal(helper.spawnedByMemberId, alice.id, '契约字段必须被消费');

    // 两条路径冲突时第二参优先（宿主最清楚谁在拉人）。
    const bob = await h.service.addMember({ teamId: h.teamId, name: 'bob', brief: 'b' });
    const helper2 = await h.service.addMember(
      { teamId: h.teamId, name: 'bob-1', brief: '帮 bob', spawnedByMemberId: alice.id },
      { spawnedByMemberId: bob.id },
    );
    assert.equal(helper2.spawnedByMemberId, bob.id, '第二参优先于契约字段');
  } finally {
    h.cleanup();
  }
});

test('系统角色开关：关掉叙述者后不再排防抖也不叫醒；已排的计时器被清；监哨同理', async () => {
  const h = setup({ narrator: { enabled: true, silentMs: 20_000, backlog: 10 } });
  try {
    const narrator = await h.service.addMember({
      teamId: h.teamId,
      name: 'narrator',
      brief: '维护总览',
      role: 'narrator',
    });
    h.runner.releaseAll();
    await h.service.settle();

    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '第一条' });
    assert.equal(
      h.scheduler.live().filter((entry) => entry.delayMs === 20_000).length,
      1,
      '开着的叙述者会排一个防抖计时器',
    );

    h.service.setNarratorEnabled(false);
    assert.equal(
      h.scheduler.live().filter((entry) => entry.delayMs === 20_000).length,
      0,
      '关掉时已排的计时器必须清掉（否则 20 秒后它还是会动一下）',
    );

    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '第二条' });
    assert.equal(
      h.scheduler.live().filter((entry) => entry.delayMs === 20_000).length,
      0,
      '关掉后不再排新的防抖',
    );

    // 开关状态可读回真源（宿主据此写 app_state，避免界面与服务不一致）。
    assert.deepEqual(h.service.getSystemRoleSwitches(), { narrator: false, monitor: false });
    h.service.setMonitorEnabled(true);
    assert.deepEqual(h.service.getSystemRoleSwitches(), { narrator: false, monitor: true });

    // 重新打开：防抖恢复。
    h.service.setNarratorEnabled(true);
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '第三条' });
    assert.equal(
      h.scheduler.live().filter((entry) => entry.delayMs === 20_000).length,
      1,
      '重新打开后防抖恢复',
    );
    h.scheduler.flushWithin(20_000);
    h.runner.releaseAll();
    await h.service.settle();
    void narrator;
  } finally {
    h.cleanup();
  }
});

test('团队运行器每轮将新模型的供应商和模型一起交给真实调用入口', async () => {
  const h = setup({ runner: null });
  try {
    for (const id of ['first', 'second']) {
      h.storage.saveProviderConfig({ id, name: id, protocol: 'anthropic', baseUrl: 'https://example.com', defaultModelId: id + '-model', models: [id + '-model'] });
    }
    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    h.storage.setSessionModel(member.sessionId, { providerId: 'first', modelId: 'first-model' });
    const seen: Array<{ providerId: string; modelId: string }> = [];
    const service = new SessionService({
      storage: h.storage, clock: h.clock, processId: 'proc_pair', team: h.service.asTurnHooks(),
      providerPort: { name: 'capture', async *streamTurn(request) {
        seen.push({ providerId: request.providerId, modelId: request.modelId });
        yield { type: 'text-delta' as const, delta: 'ok' };
        yield { type: 'finish' as const, finishReason: 'stop' };
      } },
    });
    await service.createTeamRunner().runTurn({
      sessionId: member.sessionId, text: '开工',
      model: { providerId: 'second', modelId: 'second-model' },
      coordinatorModel: { providerId: 'first', modelId: 'first-model' },
    });
    assert.deepEqual(seen, [{ providerId: 'second', modelId: 'second-model' }]);
  } finally { h.cleanup(); }
});

test('协作模型优先使用席位模型并继承协调会话供应商，未知模型给出候选', () => {
  const h = setup({ runner: null });
  try {
    h.storage.saveProviderConfig({ id: 'p', name: 'p', protocol: 'anthropic', baseUrl: 'https://example.com', defaultModelId: 'parent', models: ['parent', 'seat'] });
    const service = new SessionService({ storage: h.storage, clock: h.clock });
    const coordinator = { providerId: 'p', modelId: 'parent' };
    assert.deepEqual(service.resolveCollaborationModel(h.coordinatorSessionId, null, { modelId: 'seat' }, coordinator), { providerId: 'p', modelId: 'seat' });
    assert.throws(() => service.resolveCollaborationModel(h.coordinatorSessionId, { providerId: 'p', modelId: 'missing' }), /p\/parent.*p\/seat/);
  } finally { h.cleanup(); }
});

test('模糊低价选模只比可比较的定价：排除无 Key 供应商，缺价或跨币种如实报错', async () => {
  const h = setup({ runner: null });
  try {
    for (const id of ['p-a', 'p-b', 'p-c']) {
      h.storage.saveProviderConfig({
        id, name: id, protocol: 'anthropic', baseUrl: 'https://example.com',
        defaultModelId: `${id}-only`, models: [`${id}-only`],
      });
    }
    const priced = (providerId: string, modelId: string, input: number, output: number, currency = 'USD') => ({
      providerId, modelId, displayName: modelId,
      contextWindowTokens: null, reasoningEfforts: null, defaultReasoningEffort: null,
      supportsStreaming: true, supportsReasoning: null, supportsToolCalling: null,
      pricing: { currency, inputPerMillion: input, cacheHitInputPerMillion: null, outputPerMillion: output, sourceNote: null },
    });
    const metadata = new Map<string, ReturnType<typeof priced>>([
      ['p-a/p-a-only', priced('p-a', 'p-a-only', 0.1, 0.4)],
      // 无 Key 的供应商即使更便宜也不能被挑中——「当前有权访问」是硬前提。
      ['p-b/p-b-only', priced('p-b', 'p-b-only', 0.01, 0.01)],
    ]);
    const makePort = (withMetadata: boolean, keyed: (providerId: string) => boolean = (id) => id !== 'p-b') => ({
      providerPort: {
        name: 'priced',
        async *streamTurn() { yield { type: 'finish' as const, finishReason: 'stop' }; },
        getCachedModelMetadata: (providerId: string, modelId: string) =>
          (withMetadata ? metadata.get(`${providerId}/${modelId}`) ?? null : null),
      },
      credentialPort: {
        hasKey: async (providerId: string) => keyed(providerId),
        getKey: async (providerId: string) => (keyed(providerId) ? 'k' : null),
        setKey: async () => undefined,
        deleteKey: async () => undefined,
      },
    });

    // 前提校准：p-b 的元数据必须真的带价格，否则它被排除的原因是「缺价格」而非「无 Key」，
    // 下面的断言就会红在另一条分支上，含义被偷换。
    assert.equal(metadata.get('p-b/p-b-only')?.pricing?.inputPerMillion, 0.01);

    const service = new SessionService({ storage: h.storage, clock: h.clock, ...makePort(true) });
    assert.deepEqual(
      await service.resolveCollaborationChoice(h.coordinatorSessionId, { preference: 'fast-affordable' }),
      { providerId: 'p-a', modelId: 'p-a-only' },
    );
    // 反对易验证：放开 Key 限制后必须选更便宜的 p-b，证明上面「没选中 p-b」是 Key 过滤造成的。
    const relaxed = new SessionService({ storage: h.storage, clock: h.clock, ...makePort(true, () => true) });
    assert.deepEqual(
      await relaxed.resolveCollaborationChoice(h.coordinatorSessionId, { preference: 'fast-affordable' }),
      { providerId: 'p-b', modelId: 'p-b-only' },
    );
    assert.throws(
      () => service.resolveCollaborationModel(h.coordinatorSessionId, { preference: 'fast-affordable' }),
      /该入口不能按价格自动挑选模型/,
    );

    // 加入一个 CNY 候选：USD 与 CNY 不能混算，如实报错而不是换算或随手挑一个。
    metadata.set('p-c/p-c-only', priced('p-c', 'p-c-only', 0.2, 0.8, 'CNY'));
    await assert.rejects(
      () => service.resolveCollaborationChoice(h.coordinatorSessionId, { preference: 'fast-affordable' }),
      /币种不一致.*USD.*CNY/,
    );

    // 全部缺价格：如实报「缺少价格数据」，并列出有 Key 的候选，不猜档位。
    const noPrice = new SessionService({ storage: h.storage, clock: h.clock, ...makePort(false) });
    await assert.rejects(
      () => noPrice.resolveCollaborationChoice(h.coordinatorSessionId, { preference: 'fast-affordable' }),
      /缺少价格数据.*p-a\/p-a-only.*p-c\/p-c-only/,
    );
  } finally { h.cleanup(); }
});

test('P0 双保险第二道：成员会话模型被置空后，createTeamRunner().runTurn 仍解析出可用模型', async () => {
  /**
   * e2e-accept #202 真机抓出的 P0：不点模型选择器就建队时，成员会话拿
   * `providerId='default'` 去建 provider → 抛「供应商 default 未指定模型 ID」→ **全队一人跑不起来**。
   * 数据层已做第一道（createSession 的 member 分支回落），这是**第二道**：
   * 覆盖「会话建好之后模型又被置空」与「热切成 inherit 但父会话也没选」。
   *
   * 关键：必须验「runTurn 真的把解析后的模型传给了 provider」。
   * 只断言「没抛错」不算过——没抛错也可能根本没走到建 provider 那一步。
   */
  const h = setup({ runner: null });
  try {
    // 用户已配置供应商，但没在任何会话里选过模型。
    h.storage.saveProviderConfig({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      defaultModelId: 'deepseek-chat',
    });

    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    // 把成员会话的模型清空到「未选」（等价于热切成 inherit 且父会话也没选）。
    h.storage.setSessionModel(member.sessionId, { providerId: null, modelId: null });
    assert.equal(h.storage.getSession(member.sessionId)!.providerId, null);

    const seen: Array<{ providerId: string; modelId: string }> = [];
    const service = new SessionService({
      storage: h.storage,
      clock: h.clock,
      processId: 'proc_model_fallback',
      providerPort: {
        name: 'capture',
        async *streamTurn(request) {
          seen.push({ providerId: request.providerId, modelId: request.modelId });
          yield { type: 'text-delta' as const, delta: 'ok' };
          yield { type: 'finish' as const, finishReason: 'stop' };
        },
      },
      team: h.service.asTurnHooks(),
    });

    await service.createTeamRunner().runTurn({ sessionId: member.sessionId, text: '开工' });

    assert.equal(seen.length, 1, '应真的起了一轮 provider 调用');
    assert.equal(seen[0]!.providerId, 'deepseek', '未选供应商时应回落到首个已配置项');
    assert.equal(seen[0]!.modelId, 'deepseek-chat', '模型缺失时补该供应商默认模型');
  } finally {
    h.cleanup();
  }
});

test('P0 双保险第二道：零供应商时不伪造 id（不凭空造出 provider）', async () => {
  const h = setup({ runner: null });
  try {
    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    h.storage.setSessionModel(member.sessionId, { providerId: null, modelId: null });

    // 关键断言：零供应商时**不伪造**——runTurn 透传给 resume 的 provider/model 应保持「未选」，
    // 让上层给出「请先配置供应商」这类可行动提示，而不是编一个 id 撞出内部异常。
    // （这里不断言抛错：零供应商的报错发生在 provider 解析阶段，属上层既有行为，不是本 P0 的范围。）
    const service = new SessionService({
      storage: h.storage,
      clock: h.clock,
      processId: 'proc_no_provider',
      team: h.service.asTurnHooks(),
    });
    // providerPort 未注入 → 会走 UnsupportedProviderPort；只要错误不是「default 未指定模型」即达标。
    let thrown: unknown = null;
    try {
      await service.createTeamRunner().runTurn({ sessionId: member.sessionId, text: '开工' });
    } catch (err) {
      thrown = err;
    }
    const message = thrown instanceof Error ? thrown.message : String(thrown ?? '');
    assert.equal(
      /供应商\s*default|default 未指定模型/i.test(message),
      false,
      `不该伪造 'default' 撞出内部异常，实际：${message || '（未抛错）'}`,
    );
  } finally {
    h.cleanup();
  }
});

test('status：空板 boardHeadSeq=0，协调员用量单列', async () => {
  const h = setup({ runner: null });
  try {
    const status = h.service.getStatus(h.teamId);
    assert.equal(status.boardHeadSeq, 1, '建队会落一条开张系统行');
    const coordinator = status.members.find((member) => member.role === 'coordinator')!;
    const usage = status.memberUsage.find((item) => item.memberId === coordinator.id)!;
    assert.equal(usage.callCount, 0);
    assert.equal(usage.totalTokens, 0);
    void expect;
  } finally {
    h.cleanup();
  }
});

test('P0 口径钉：显式选过已删除供应商（ghost）→ runTurn 原样透传，不静默回落', async () => {
  /**
   * verifier-2 #217⑤ / coordinator #218③：回落只救「未选」，不救「选错了」。
   * 成员会话显式拿着一个已删除的供应商 id 时，必须原样透传让上层报
   * 「这个供应商没了，请重选」——静默换成「首个已配置」会让用户以为切换成功了，
   * 实际跑的是另一个模型（「假生效」的极端形态）。注释会被下次重构改掉，用例不会。
   */
  const h = setup({ runner: null });
  try {
    // 库里有一个真实可用的供应商——若实现错误地「见 ghost 就回落」，就会落到它身上。
    h.storage.saveProviderConfig({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      defaultModelId: 'deepseek-chat',
    });

    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    // 模拟「用户显式选过 ghost，后来这个供应商被删了」：会话行留着 ghost，配置表里没有它。
    h.storage.setSessionModel(member.sessionId, { providerId: 'ghost', modelId: 'ghost-model' });
    assert.equal(h.storage.getProviderConfig('ghost'), null, '前提：ghost 确实不在配置表里');

    const seen: Array<{ providerId: string; modelId: string }> = [];
    const service = new SessionService({
      storage: h.storage,
      clock: h.clock,
      processId: 'proc_ghost_provider',
      providerPort: {
        name: 'capture',
        async *streamTurn(request) {
          seen.push({ providerId: request.providerId, modelId: request.modelId });
          yield { type: 'text-delta' as const, delta: 'ok' };
          yield { type: 'finish' as const, finishReason: 'stop' };
        },
      },
      team: h.service.asTurnHooks(),
    });

    await service.createTeamRunner().runTurn({ sessionId: member.sessionId, text: '开工' });

    assert.equal(seen.length, 1, '应真的起了一轮 provider 调用（不是断言没抛错）');
    assert.equal(seen[0]!.providerId, 'ghost', '显式选过的供应商必须原样透传，不得静默替换');
    assert.equal(seen[0]!.modelId, 'ghost-model', '显式选过的模型同样原样透传');
  } finally {
    h.cleanup();
  }
});

test('队内互读接缝：peerWorkspaceRoots 返回全队根（含协调工作区）；killed/非成员/归档一律收敛', async () => {
  /**
   * 队内互读豁免的宿主查询缝：gate 的 teamPeerRoots 钩子由宿主一行接到这里。
   * 口径：**按域不按角色**（全队根一份列表）；已终止成员的副本不再算同域；
   * 非团队成员/已归档团队返回 null（gate 侧 fail-closed 回到既有审批）。
   */
  const ctx = createIsolatedTestContext('jsll-team-peer-roots-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const service = new TeamService({
      storage,
      clock,
      scheduler: fakeScheduler(),
      provisionWorkspace: async (input) => ({
        mode: input.requestedMode,
        requestedMode: input.requestedMode,
        workspacePath: `${ctx.rootDir}/team-ws/${input.memberName}`,
        degraded: false,
        notice: null,
        branch: input.requestedMode === 'branch' ? `team/${input.memberName}` : null,
      }),
    });
    const coordinator = storage.createSession({ title: '协调', workspaceRoot: ctx.workspaceDir });
    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '互读队' });

    const alice = await service.addMember({
      teamId: team.id,
      name: 'alice',
      brief: 'a',
      workspaceMode: 'share',
    });
    const bob = await service.addMember({ teamId: team.id, name: 'bob', brief: 'b' });

    // ① 任一队内会话（执行员/协调员）拿到的都是同一份「全队根」——按域不按角色。
    const expectedRoots = [ctx.workspaceDir, alice.workspacePath];
    for (const sessionId of [coordinator.id, alice.sessionId, bob.sessionId]) {
      const roots = service.peerWorkspaceRoots(sessionId);
      assert.ok(roots, '队内会话应拿到根列表');
      assert.equal(roots.length, expectedRoots.length, 'inherit 与协调员共根要去重，只留一份');
      for (const root of expectedRoots) {
        assert.ok(roots.includes(root), `根列表应含 ${root}`);
      }
    }

    // ② killed 成员的副本立刻退出同域：人都没了，副本不该继续给别人免审批背书。
    service.killMember({ teamId: team.id, memberId: alice.id });
    const afterKill = service.peerWorkspaceRoots(bob.sessionId);
    assert.ok(afterKill);
    assert.equal(afterKill.includes(alice.workspacePath), false, '已终止成员的副本不再算同域');
    assert.ok(afterKill.includes(ctx.workspaceDir), '协调工作区仍在');
    assert.equal(service.peerWorkspaceRoots(alice.sessionId), null, '被终止者自己也没有团队上下文了');

    // ③ 非团队成员：null（gate 侧据此 fail-closed）。
    const outsider = storage.createSession({ title: '队外', workspaceRoot: ctx.workspaceDir });
    assert.equal(service.peerWorkspaceRoots(outsider.id), null);
    assert.equal(service.peerWorkspaceRoots('session_not_exist'), null);

    // ④ 团队归档后：全员 null。
    service.disbandTeam(team.id);
    assert.equal(service.peerWorkspaceRoots(bob.sessionId), null);
    assert.equal(service.peerWorkspaceRoots(coordinator.id), null);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('P0 canCreateTeam 与 createTeam(templateId)：模板装配、只读继承、占位 brief 与异常汇总', async () => {
  const ctx = createIsolatedTestContext('jsll-team-tpl-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const runner = fakeRunner(storage);
  const service = new TeamService({
    storage,
    clock,
    runner,
    scheduler: fakeScheduler(),
    provisionWorkspace: async (input) => ({
      mode: input.requestedMode,
      requestedMode: input.requestedMode,
      workspacePath: `${ctx.rootDir}/team-ws/${input.memberName}`,
      degraded: false,
      notice: null,
      branch: null,
    }),
  });

  try {
    const main = storage.createSession({ title: '主会话', workspaceRoot: ctx.workspaceDir });
    const side = storage.createSession({
      title: '侧边会话',
      workspaceRoot: ctx.workspaceDir,
      kind: 'side',
      parentSessionId: main.id,
    });
    const deletedMain = storage.createSession({ title: '已删主会话', workspaceRoot: ctx.workspaceDir });
    storage.deleteSession(deletedMain.id, false);

    assert.equal(service.canCreateTeam(main.id), true);
    assert.equal(service.canCreateTeam(side.id), false, 'side 会话不能建队');
    assert.equal(service.canCreateTeam(deletedMain.id), false, '已软删会话不能建队');
    assert.equal(service.canCreateTeam('sess_missing'), false);

    // 不存在的模板 / 已归档模板均在建队前拒掉，不留空队
    assert.throws(
      () => service.createTeam({ coordinatorSessionId: main.id, title: '坏队', templateId: 'tpl_none' }),
      /not found|TeamTemplate/i,
    );
    assert.equal(service.canCreateTeam(main.id), true, '模板不存在失败不应留下半残团队');

    const archivedTpl = storage.saveTeamTemplate({
      name: '已归档模板',
      defaultReadonly: false,
      members: [],
    });
    storage.archiveTeamTemplate(archivedTpl.id, true);
    assert.throws(
      () => service.createTeam({ coordinatorSessionId: main.id, title: '归档模板队', templateId: archivedTpl.id }),
      /已归档/,
    );

    // 正常模板：包含 inherit（有 brief / 无 brief 占位）+ share（异步副本）+ 非法 coordinator（异常进系统行）
    const tpl = storage.saveTeamTemplate({
      name: '研发标准组',
      defaultReadonly: true,
      members: [
        {
          name: 'worker-a',
          role: 'executor',
          modelId: null,
          enableWrite: true,
          enableMcp: false,
          enableSubagent: false,
          workspaceMode: 'inherit',
          brief: '@worker-a 先看接口文档',
        },
        {
          name: 'reviewer',
          role: 'verifier',
          modelId: null,
          enableWrite: false,
          enableMcp: false,
          enableSubagent: false,
          workspaceMode: 'share',
          brief: null,
        },
        {
          name: 'dup-coord',
          role: 'coordinator',
          modelId: null,
          enableWrite: true,
          enableMcp: true,
          enableSubagent: true,
          workspaceMode: 'inherit',
          brief: null,
        },
      ],
    });

    const team = service.createTeam({
      coordinatorSessionId: main.id,
      title: '模板建队',
      templateId: tpl.id,
    });
    await service.settle();

    assert.equal(team.teamReadonly, true, '未显式传 teamReadonly 时应采用模板的 defaultReadonly');
    assert.equal(service.canCreateTeam(main.id), false, '建队后不可重复判断为可建队');
    assert.equal(runner.calls.length, 0, '模板装配成员必须 autoWake: false，不能自动唤醒烧 token');

    const status = service.getStatus(team.id);
    const names = status.members.map((m) => m.name);
    assert.ok(names.includes('worker-a'));
    assert.ok(names.includes('reviewer'));
    assert.equal(names.includes('dup-coord'), false, '非法 coordinator 成员不应入册');

    const board = service.readBoardAs(null, { teamId: team.id, limit: 50 });
    assert.ok(board.some((m) => m.text.includes('@worker-a 先看接口文档')));
    assert.ok(
      board.some((m) => m.text.includes('按团队模板就位，待协调员分配任务')),
      '模板成员无 brief 时应写入占位说明',
    );
    assert.ok(
      board.some((m) => m.kind === 'system' && m.text.includes('dup-coord') && m.text.includes('不能拉第二个协调员')),
      '成员异常应汇总进系统留言',
    );

    // 显式传 teamReadonly: false 覆盖模板默认值；解散后 main 可再次建队
    service.disbandTeam(team.id);
    assert.equal(service.canCreateTeam(main.id), true, '原团队归档后主会话可再次建队');
    const overrideTeam = service.createTeam({
      coordinatorSessionId: main.id,
      title: '覆盖只读',
      teamReadonly: false,
      templateId: tpl.id,
    });
    await service.settle();
    assert.equal(overrideTeam.teamReadonly, false, '显式传入 teamReadonly 应覆盖模板默认');
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('P1 setPermissionMode：协调会话切换权限同步活跃成员，不改 killed、已归档团队与无关会话', async () => {
  const ctx = createIsolatedTestContext('jsll-team-perm-sync-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });

  try {
    const service = new TeamService({ storage, clock, scheduler: fakeScheduler() });
    const sessionService = new SessionService({ storage, clock, processId: 'proc_perm' });

    const coordinator = storage.createSession({
      title: '协调会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const unrelated = storage.createSession({
      title: '无关主会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const oldCoordinator = storage.createSession({
      title: '已归档队协调员',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });

    // 先建一个历史团队并归档，其成员不应受其他操作影响（且若同一协调员重开新队，旧归档队成员也不被改）
    const archivedTeam = service.createTeam({ coordinatorSessionId: oldCoordinator.id, title: '旧队' });
    const archivedMember = await service.addMember({ teamId: archivedTeam.id, name: 'old-worker', brief: 'old' });
    service.disbandTeam(archivedTeam.id);

    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '权限同步队' });
    const alice = await service.addMember({ teamId: team.id, name: 'alice', brief: 'a' });
    const bob = await service.addMember({ teamId: team.id, name: 'bob', brief: 'b' });
    const charlie = await service.addMember({ teamId: team.id, name: 'charlie', brief: 'c' });
    storage.setTeamMemberState(bob.id, 'stopped');
    service.killMember({ teamId: team.id, memberId: charlie.id });

    // 推进时钟，验证 updatedAt 也同步刷新
    clock.advanceMs(5_000);
    const expectedTs = clock.nowIso();

    const updatedCoord = sessionService.setPermissionMode(coordinator.id, 'smart');
    assert.equal(updatedCoord.permissionMode, 'smart');
    assert.equal(updatedCoord.updatedAt, expectedTs);

    const freshAlice = storage.getSession(alice.sessionId)!;
    const freshBob = storage.getSession(bob.sessionId)!;
    const freshCharlie = storage.getSession(charlie.sessionId)!;
    const freshUnrelated = storage.getSession(unrelated.id)!;
    const freshArchived = storage.getSession(archivedMember.sessionId)!;

    assert.equal(freshAlice.permissionMode, 'smart', 'waiting 成员应同步为 smart');
    assert.equal(freshAlice.updatedAt, expectedTs);
    assert.equal(freshBob.permissionMode, 'smart', 'stopped 活跃成员也应同步为 smart');
    assert.equal(freshBob.updatedAt, expectedTs);
    assert.equal(freshCharlie.permissionMode, 'ask', 'killed 成员不得同步变更');
    assert.equal(freshUnrelated.permissionMode, 'ask', '无关会话不得变更');
    assert.equal(freshArchived.permissionMode, 'ask', '已归档团队成员不得变更');

    // 验证同坐标协调员先归档旧队再建新队：切换权限只改新队活跃成员，不改旧归档队成员
    const reCoordinator = oldCoordinator;
    const newTeam = service.createTeam({ coordinatorSessionId: reCoordinator.id, title: '新队' });
    const freshNewWorker = await service.addMember({ teamId: newTeam.id, name: 'new-worker', brief: 'n' });
    clock.advanceMs(5_000);
    sessionService.setPermissionMode(reCoordinator.id, 'full');
    assert.equal(storage.getSession(freshNewWorker.sessionId)!.permissionMode, 'full');
    assert.equal(storage.getSession(archivedMember.sessionId)!.permissionMode, 'ask', '旧归档队成员仍保留 ask');
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('G2 resumeStopped：只唤醒 stopped 且未 killed 的非协调员成员并写系统通知', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    const bob = await h.service.addMember({ teamId: h.teamId, name: 'bob', brief: 'b' });
    const carol = await h.service.addMember({ teamId: h.teamId, name: 'carol', brief: 'c' });
    h.runner.releaseAll();
    await h.service.settle();

    h.service.stopMember({ teamId: h.teamId, memberId: alice.id });
    h.service.stopMember({ teamId: h.teamId, memberId: bob.id });
    h.service.killMember({ teamId: h.teamId, memberId: carol.id });

    const callsBefore = h.runner.calls.length;
    const res = h.service.resumeStopped(h.teamId);
    assert.equal(res.resumed, 2);
    assert.equal(h.runner.calls.length, callsBefore + 2);
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'working');
    assert.equal(h.storage.getTeamMember(bob.id)!.state, 'working');
    assert.equal(h.storage.getTeamMember(carol.id)!.state, 'killed');

    const msgs = h.storage.readTeamMessages(h.teamId, { since: 0, limit: 100 });
    assert.ok(msgs.some((m) => m.sender === 'system' && m.text.includes('全队已恢复')));

    // 没有 stopped 成员时返回 0 且不刷冗余通知
    const msgsBeforeEmpty = msgs.length;
    const emptyRes = h.service.resumeStopped(h.teamId);
    assert.equal(emptyRes.resumed, 0);
    assert.equal(h.storage.readTeamMessages(h.teamId, { since: 0, limit: 100 }).length, msgsBeforeEmpty);

    h.runner.releaseAll();
    await h.service.settle();
  } finally {
    h.cleanup();
  }
});

test('G2 wakeMember：用户取消（ABORTED）不写误导报错且不快进游标；真失败才写报错', async () => {
  const h = setup();
  try {
    const alice = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    h.runner.releaseAll();
    await h.service.settle();

    const headAfterInit = h.storage.getTeamBoardHeadSeq(h.teamId);

    // 1. 被 ABORTED 中断：置 stopped，不发「唤醒成员失败」，也不快进游标
    h.runner.failNextWith = new CoreError('ABORTED', '用户手动停止');
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice 请继续' });
    await h.service.settle();
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'stopped');

    const msgsAfterAbort = h.storage.readTeamMessages(h.teamId, { since: 0, limit: 100 });
    assert.equal(
      msgsAfterAbort.some((m) => m.sender === 'system' && m.text.includes('唤醒成员「alice」失败')),
      false,
      'ABORTED 不得写入误导性的失败提示',
    );
    const cursorAfterAbort = h.storage.getAppState(`team.member.cursor.${alice.id}`) as {
      since: number;
    } | null;
    assert.ok(cursorAfterAbort);
    assert.equal(cursorAfterAbort!.since, headAfterInit, '中断时不得快进已读游标');

    // 2. 真实异常：置 stopped，写入「唤醒成员失败」提示
    h.runner.failNextWith = new Error('上游模型连接超时');
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice 再试一次' });
    await h.service.settle();
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'stopped');
    const msgsAfterErr = h.storage.readTeamMessages(h.teamId, { since: 0, limit: 100 });
    assert.ok(
      msgsAfterErr.some((m) => m.sender === 'system' && m.text.includes('唤醒成员「alice」失败')),
    );

    // 3. 正常收尾：置 waiting，且游标推进到最新板头
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice 这次正常跑完' });
    await Promise.resolve();
    h.runner.releaseAll();
    await h.service.settle();
    assert.equal(h.storage.getTeamMember(alice.id)!.state, 'waiting');
    const cursorAfterOk = h.storage.getAppState(`team.member.cursor.${alice.id}`) as {
      since: number;
    } | null;
    assert.ok(cursorAfterOk);
    assert.equal(cursorAfterOk!.since, h.storage.getTeamBoardHeadSeq(h.teamId));
  } finally {
    h.cleanup();
  }
});

test('G2 平级防乒乓熔断：连续互 @ 超 6 次停止自动唤醒并提示 @coordinator，协调员介入后重置', async () => {
  const h = setup();
  try {
    await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    const bob = await h.service.addMember({ teamId: h.teamId, name: 'bob', brief: 'b' });
    h.runner.releaseAll();
    await h.service.settle();

    // 连续 6 跳平级互 @：均正常唤醒；检查第一次互 @ 唤醒提示已优化，不再诱导无意义互 @ 乒乓
    for (let i = 1; i <= 6; i += 1) {
      const from = i % 2 === 1 ? 'alice' : 'bob';
      const to = i % 2 === 1 ? 'bob' : 'alice';
      h.service.postMessage({ teamId: h.teamId, sender: from, text: `@${to} 第 ${i} 跳` });
      await Promise.resolve();
      if (i === 1) {
        const wakePrompt = h.runner.calls[h.runner.calls.length - 1]?.text ?? '';
        assert.ok(wakePrompt.includes('@coordinator'));
        assert.ok(wakePrompt.includes('乒乓'));
      }
      h.runner.releaseAll();
      await h.service.settle();
    }

    const callsBeforeTrip = h.runner.calls.length;
    // 第 7 跳无协调员介入：触发熔断，不再唤醒同级，写系统汇总提醒
    h.service.postMessage({ teamId: h.teamId, sender: 'alice', text: '@bob 第 7 跳应该熔断' });
    await h.service.settle();
    assert.equal(h.runner.calls.length, callsBeforeTrip, '超限后不得继续自动唤醒同级');
    assert.equal(h.storage.getTeamMember(bob.id)!.state, 'waiting');

    const msgs = h.storage.readTeamMessages(h.teamId, { since: 0, limit: 100 });
    assert.ok(
      msgs.some((m) => m.sender === 'system' && m.text.includes('熔断') && m.text.includes('@coordinator')),
    );

    // 协调员介入后重置计数，同级通信恢复
    h.service.postMessage({ teamId: h.teamId, sender: 'coordinator', text: '@alice 收口后再交给 bob' });
    await Promise.resolve();
    h.runner.releaseAll();
    await h.service.settle();

    const callsAfterReset = h.runner.calls.length;
    h.service.postMessage({ teamId: h.teamId, sender: 'alice', text: '@bob 协调员已确认，请接力' });
    await Promise.resolve();
    assert.equal(h.runner.calls.length, callsAfterReset + 1);
    h.runner.releaseAll();
    await h.service.settle();
  } finally {
    h.cleanup();
  }
});

test('成员会话模型被清空后，唤醒仍优先继承协调父会话最近有效轮次而非最新配置供应商', async () => {
  const h = setup({ runner: null });
  try {
    h.storage.saveProviderConfig({
      id: 'local-mock',
      name: '本地Mock',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:4001/v1',
      defaultModelId: 'mock-a',
      models: ['mock-a', 'mock-b'],
    });
    h.clock.advanceMs(1000);
    h.storage.saveProviderConfig({
      id: 'cloud-nokey',
      name: '无Key云端',
      protocol: 'openai-compatible',
      baseUrl: 'https://nokey.invalid/v1',
      defaultModelId: 'ghost-1',
      models: ['ghost-1'],
    });
    h.storage.createTurn({
      id: 'turn_coord_1',
      sessionId: h.coordinatorSessionId,
      providerId: 'local-mock',
      modelId: 'mock-a',
    });

    const member = await h.service.addMember({ teamId: h.teamId, name: 'alice', brief: 'a' });
    h.storage.setSessionModel(member.sessionId, { providerId: null, modelId: null });

    const seen: Array<{ providerId: string; modelId: string }> = [];
    const service = new SessionService({
      storage: h.storage,
      clock: h.clock,
      processId: 'proc_parent_turn_fallback',
      providerPort: {
        name: 'capture',
        async *streamTurn(request) {
          seen.push({ providerId: request.providerId, modelId: request.modelId });
          yield { type: 'text-delta' as const, delta: 'ok' };
          yield { type: 'finish' as const, finishReason: 'stop' };
        },
      },
      team: h.service.asTurnHooks(),
    });

    await service.createTeamRunner().runTurn({ sessionId: member.sessionId, text: '开工' });

    assert.equal(seen.length, 1);
    assert.equal(seen[0]!.providerId, 'local-mock');
    assert.equal(seen[0]!.modelId, 'mock-a');
  } finally {
    h.cleanup();
  }
});
