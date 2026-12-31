import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { disposeWin32HandleWorker, ExecutionGate } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/executor.js';
import { getToolSchemas, TEAM_TOOL_NAMES } from '../../src/core/tools/schemas.js';
import { TeamService } from '../../src/core/team-service.js';
import { createGenericMultiProtocolProvider } from '../../src/core/provider/index.js';
import { InMemoryCredentialPort, createTestNetworkAuthorizer } from '../provider/sse-fixtures.js';
import type { TeamToolMemberContext, TeamToolPorts } from '../../src/core/tools/team-tools.js';
import {
  buildTeamMemberContextText,
  explainTeamToolDenial,
  isTeamMemberWriteDenied,
  isValidCronExpr,
  nextCronFireAt,
  planAddMembers,
  resolveTeamOmittedTools,
  resolveTeamToolNames,
  runTeamTool,
  TEAM_MEMBER_WRITE_TOOLS,
} from '../../src/core/tools/team-tools.js';
import type {
  BoardMessage,
  Session,
  SubagentProfile,
  Team,
  TeamAddMemberInput,
  TeamChannel,
  TeamMember,
  TeamMemberRole,
  TeamPostMessageInput,
  TeamReadBoardInput,
  TeamStatus,
  TeamTimer,
  TeamWorkspaceMode,
} from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

const clock = new MutableClock(Date.parse('2026-11-20T02:00:00.000Z'));

// ---------------------------------------------------------------- 团队 stub（端口契约）

interface TeamStubOptions {
  role?: TeamMemberRole;
  teamReadonly?: boolean;
  enableWrite?: boolean;
  enableSubagent?: boolean;
  spawnedByMemberId?: string | null;
  memberName?: string;
  workspaceMode?: TeamWorkspaceMode;
}

interface TeamStub {
  ports: TeamToolPorts;
  member: TeamToolMemberContext;
  added: TeamAddMemberInput[];
  posted: TeamPostMessageInput[];
  parked: Array<{ memberId: string; since: number; mentionsOnly: boolean }>;
  timers: Array<Parameters<TeamToolPorts['scheduleTimer']>[0]>;
  killed: string[];
  messages: BoardMessage[];
  /** 原始读板（未做任何私聊过滤）：readBoard / readBoardAs 两种口径都基于它。 */
  baseReadBoard(input: TeamReadBoardInput): BoardMessage[];
  /** 让 resolveMemberContext 对指定 sessionId 返回 null（模拟非团队成员）。 */
  nonMemberSessionIds: Set<string>;
}

function makeMember(options: TeamStubOptions = {}): TeamToolMemberContext {
  return {
    teamId: 'team_1',
    teamTitle: 'M4 攻坚队',
    memberId: 'tm_1',
    memberName: options.memberName ?? 'alpha',
    role: options.role ?? 'coordinator',
    teamReadonly: options.teamReadonly ?? false,
    enableWrite: options.enableWrite ?? true,
    enableMcp: true,
    enableSubagent: options.enableSubagent ?? true,
    spawnedByMemberId: options.spawnedByMemberId ?? null,
    workspacePath: 'C:/mock-data/Mile90TeamWorkspaces/team_1/alpha',
    workspaceMode: options.workspaceMode ?? 'share',
  };
}

function makeBoardMessage(seq: number, overrides: Partial<BoardMessage> = {}): BoardMessage {
  return {
    seq,
    teamId: 'team_1',
    sender: 'beta',
    text: `message ${seq}`,
    mentions: [],
    channel: 'main',
    kind: 'post',
    dmTo: null,
    createdAt: '2026-11-20T02:00:00.000Z',
    ...overrides,
  };
}

function makeTeamStub(options: TeamStubOptions = {}): TeamStub {
  const member = makeMember(options);
  const stub: TeamStub = {
    member,
    added: [],
    posted: [],
    parked: [],
    timers: [],
    killed: [],
    messages: [],
    baseReadBoard(input: TeamReadBoardInput) {
      if (input.seqs) {
        return stub.messages.filter((m) => input.seqs!.includes(m.seq));
      }
      const since = input.since ?? 0;
      const limit = input.limit ?? 20;
      return stub.messages
        .filter((m) => m.seq > since)
        .filter((m) => (input.channel ? m.channel === input.channel : true))
        .slice(0, limit);
    },
    nonMemberSessionIds: new Set<string>(),
    ports: null as unknown as TeamToolPorts,
  };

  const members: TeamMember[] = [
    {
      id: member.memberId,
      teamId: member.teamId,
      name: member.memberName,
      role: member.role,
      sessionId: 'sess_self',
      modelId: null,
      enableWrite: member.enableWrite,
      enableMcp: member.enableMcp,
      enableSubagent: member.enableSubagent,
      workspaceMode: 'inherit',
      workspacePath: member.workspacePath,
      spawnedByMemberId: member.spawnedByMemberId,
      state: 'working',
      createdAt: '2026-11-20T02:00:00.000Z',
    },
    {
      id: 'tm_beta',
      teamId: member.teamId,
      name: 'beta',
      role: 'executor',
      sessionId: 'sess_beta',
      modelId: null,
      enableWrite: true,
      enableMcp: true,
      enableSubagent: false,
      workspaceMode: 'inherit',
      workspacePath: 'C:/mock-data/Mile90TeamWorkspaces/team_1/beta',
      spawnedByMemberId: 'tm_1',
      state: 'waiting',
      createdAt: '2026-11-20T02:00:01.000Z',
    },
    {
      id: 'tm_gamma',
      teamId: member.teamId,
      name: 'gamma',
      role: 'executor',
      sessionId: 'sess_gamma',
      modelId: null,
      enableWrite: true,
      enableMcp: true,
      enableSubagent: false,
      workspaceMode: 'inherit',
      workspacePath: 'C:/mock-data/Mile90TeamWorkspaces/team_1/gamma',
      spawnedByMemberId: null,
      state: 'working',
      createdAt: '2026-11-20T02:00:02.000Z',
    },
  ];

  const status = (): TeamStatus => ({
    team: {
      id: member.teamId,
      coordinatorSessionId: 'sess_self',
      title: member.teamTitle,
      teamReadonly: member.teamReadonly,
      createdAt: '2026-11-20T02:00:00.000Z',
      archivedAt: null,
    },
    members,
    channels: [],
    boardHeadSeq: stub.messages.length > 0 ? stub.messages[stub.messages.length - 1]!.seq : 0,
    memberUsage: [],
    totalUsage: {
      callCount: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      cacheHitRate: null,
    },
  });

  stub.ports = {
    resolveMemberContext(sessionId: string) {
      return stub.nonMemberSessionIds.has(sessionId) ? null : member;
    },
    getStatus() {
      return status();
    },
    postMessage(input: TeamPostMessageInput) {
      stub.posted.push(input);
      const message = makeBoardMessage(stub.messages.length + 1, {
        sender: input.sender,
        text: input.text,
        channel: input.channel ?? 'main',
        kind: input.dmTo ? 'dm' : 'post',
        dmTo: input.dmTo ?? null,
        mentions: [...input.text.matchAll(/@([A-Za-z0-9_-]+)/g)].map((m) => m[1]!),
      });
      stub.messages.push(message);
      return message;
    },
    readBoard(input: TeamReadBoardInput) {
      // fail-closed 端口：无查看者身份 → 一律不含 dm（复刻 TeamService.readBoard 口径）
      return stub.baseReadBoard(input).filter((m) => m.kind !== 'dm');
    },
    readBoardAs(viewer: TeamToolMemberContext, input: TeamReadBoardInput) {
      const rows = stub.baseReadBoard(input);
      // 复刻服务层口径：dm 只对发送者、收件人、管理/观察角色可见
      return rows.filter((message) => {
        if (message.kind !== 'dm') return true;
        if (message.sender === viewer.memberName) return true;
        if (message.dmTo === viewer.memberName) return true;
        return viewer.role === 'coordinator' || viewer.role === 'narrator' || viewer.role === 'monitor';
      });
    },
    addMember(input: TeamAddMemberInput) {
      stub.added.push(input);
      return {
        id: `tm_${input.name}`,
        teamId: input.teamId,
        name: input.name,
        role: input.role ?? 'executor',
        sessionId: `sess_${input.name}`,
        modelId: input.modelId ?? null,
        enableWrite: input.enableWrite ?? true,
        enableMcp: input.enableMcp ?? true,
        enableSubagent: input.enableSubagent ?? false,
        workspaceMode: input.workspaceMode ?? 'inherit',
        workspacePath: `C:/mock-data/Mile90TeamWorkspaces/team_1/${input.name}`,
        spawnedByMemberId: input.spawnedByMemberId ?? null,
        state: 'working',
        createdAt: '2026-11-20T02:00:03.000Z',
      };
    },
    setMemberModel({ memberId, modelId }) {
      const target = members.find((m) => m.id === memberId)!;
      const updated = { ...target, modelId };
      members[members.indexOf(target)] = updated;
      return updated;
    },
    killMember({ memberId }) {
      stub.killed.push(memberId);
      const target = members.find((m) => m.id === memberId)!;
      return { killed: true, memberName: target.name, releasedWorkspace: null };
    },
    setTitle({ title }) {
      member.teamTitle = title;
      return {
        id: member.teamId,
        coordinatorSessionId: 'sess_self',
        title,
        teamReadonly: member.teamReadonly,
        createdAt: '2026-11-20T02:00:00.000Z',
        archivedAt: null,
      } satisfies Team;
    },
    createChannel(input) {
      return {
        teamId: input.teamId,
        name: input.name,
        members: input.members,
        createdBy: input.createdBy,
        createdAt: '2026-11-20T02:00:04.000Z',
      } satisfies TeamChannel;
    },
    parkMember(input) {
      stub.parked.push({ memberId: input.memberId, since: input.since, mentionsOnly: input.mentionsOnly });
    },
    scheduleTimer(input) {
      stub.timers.push(input);
      return {
        id: `tt_${stub.timers.length}`,
        teamId: input.teamId,
        targetMemberId: input.targetMemberId,
        kind: input.kind,
        durationSeconds: input.durationSeconds,
        cronExpr: input.cronExpr,
        maxIterations: input.maxIterations,
        isDaemon: input.isDaemon,
        exactTiming: input.exactTiming,
        timerCondition: input.timerCondition,
        nextFireAt: input.nextFireAt,
        firedCount: 0,
        createdAt: '2026-11-20T02:00:00.000Z',
      } satisfies TeamTimer;
    },
    listModels() {
      return [{ providerId: 'deepseek', modelId: 'deepseek-v4-flash', label: 'DeepSeek Flash' }];
    },
  };

  return stub;
}

function ctx(sessionId = 'sess_self') {
  return { sessionId, turnId: 'turn_1', callId: 'call_1' };
}

// ---------------------------------------------------------------- 角色 → 工具清单

test('角色裁剪：协调员全量、执行员受限、复核员只读、叙述者只读板、监哨可发帖', () => {
  assert.deepEqual(resolveTeamToolNames({ ...makeMember(), role: 'coordinator' }), [
    'team',
    'post_message',
    'read_board',
    'team_wait',
    'send_message',
    'schedule',
  ]);

  // 执行员默认（无自拉帮手）：没有 team，也不能定向私聊
  const executorPlain = resolveTeamToolNames({ ...makeMember(), role: 'executor', enableSubagent: false });
  assert.deepEqual(executorPlain, ['post_message', 'read_board', 'team_wait', 'schedule']);

  // 开了自拉帮手才多一个 team（还要靠 team status 看花名册）
  const executorHelper = resolveTeamToolNames({ ...makeMember(), role: 'executor', enableSubagent: true });
  assert.deepEqual(executorHelper, ['team', 'post_message', 'read_board', 'team_wait', 'schedule']);

  // 复核员：只读 + 留言 + 睡等出口（不给 team_wait 只能反复轮询烧额度）
  assert.deepEqual(resolveTeamToolNames({ ...makeMember(), role: 'verifier' }), [
    'post_message',
    'read_board',
    'team_wait',
  ]);

  // 叙述者：只读板（总览由宿主代写入库）
  assert.deepEqual(resolveTeamToolNames({ ...makeMember(), role: 'narrator' }), ['read_board']);

  // 监哨：只读板 + 发帖（异常要 @协调员）+ 睡等
  assert.deepEqual(resolveTeamToolNames({ ...makeMember(), role: 'monitor' }), [
    'post_message',
    'read_board',
    'team_wait',
  ]);
});

test('写工具剥离：只读角色/全队只读/关掉写开关三路都剥 write_file 等，成员也不给 ask_user_question', () => {
  const omittedFor = (patch: Partial<TeamToolMemberContext>) =>
    resolveTeamOmittedTools({ ...makeMember(), ...patch });

  // 协调员正常态：只剥成员专属禁项（协调员本身保留提问与计划出口）
  assert.deepEqual(omittedFor({ role: 'coordinator' }), []);

  // 复核员：四个写工具全剥 + 提问/计划出口
  const verifierOmitted = omittedFor({ role: 'verifier' });
  for (const name of TEAM_MEMBER_WRITE_TOOLS) {
    assert.ok(
      (verifierOmitted as string[]).includes(name),
      `复核员应剥掉 ${name}`,
    );
  }
  assert.ok(verifierOmitted.includes('ask_user_question'));
  assert.ok(verifierOmitted.includes('exit_plan_mode'));

  // 全队只读：执行员也剥写工具
  const teamReadonlyOmitted = omittedFor({ role: 'executor', teamReadonly: true });
  assert.ok(teamReadonlyOmitted.includes('write_file'));
  assert.ok(teamReadonlyOmitted.includes('run_command'));

  // 关掉写开关：即使角色是执行员、团队可写，也剥
  const writeOffOmitted = omittedFor({ role: 'executor', enableWrite: false });
  assert.ok(writeOffOmitted.includes('write_file'));

  // 三路全亮：什么都不剥写相关的
  const executable = omittedFor({ role: 'executor', enableWrite: true, teamReadonly: false });
  assert.equal(executable.includes('write_file'), false);
  assert.equal(executable.includes('run_command'), false);

  // 分发侧同源判定
  assert.equal(isTeamMemberWriteDenied(makeMember({ role: 'verifier' }), 'write_file'), true);
  assert.equal(isTeamMemberWriteDenied(makeMember({ role: 'executor', teamReadonly: true }), 'run_command'), true);
  assert.equal(isTeamMemberWriteDenied(makeMember({ role: 'executor' }), 'write_file'), false);
  // 只读地板不误伤读工具
  assert.equal(isTeamMemberWriteDenied(makeMember({ role: 'verifier' }), 'read_file'), false);
});

test('分发侧硬拒：schema 里没有的工具真调进来也被拒（越权 kill/model、复核员写文件、成员提问）', () => {
  const verifier = makeMember({ role: 'verifier' });
  assert.ok(explainTeamToolDenial(verifier, 'team')?.includes('复核员'));
  assert.ok(explainTeamToolDenial(verifier, 'send_message')?.includes('复核员'));
  assert.equal(explainTeamToolDenial(verifier, 'read_board'), null);
  assert.equal(explainTeamToolDenial(verifier, 'post_message'), null);
  assert.ok(explainTeamToolDenial(verifier, 'write_file')?.includes('只读'));

  const narrator = makeMember({ role: 'narrator' });
  assert.ok(explainTeamToolDenial(narrator, 'post_message')?.includes('叙述者'));
  assert.equal(explainTeamToolDenial(narrator, 'read_board'), null);

  const executorNoHelper = makeMember({ role: 'executor', enableSubagent: false });
  assert.ok(explainTeamToolDenial(executorNoHelper, 'team')?.includes('执行员'));
  assert.equal(explainTeamToolDenial(executorNoHelper, 'schedule'), null);

  const executor = makeMember({ role: 'executor', enableSubagent: true });
  assert.equal(explainTeamToolDenial(executor, 'team'), null);
  // 成员不得直接问用户，也不得退出协调会话的计划模式
  assert.ok(explainTeamToolDenial(executor, 'ask_user_question')?.includes('留言板'));
  assert.ok(explainTeamToolDenial(executor, 'exit_plan_mode')?.includes('计划模式'));
  // 协调员保留提问与计划出口
  assert.equal(explainTeamToolDenial(makeMember({ role: 'coordinator' }), 'ask_user_question'), null);
});

// ---------------------------------------------------------------- 成员上下文注入

test('成员上下文注入：含团队、名字、角色、工作区与汇报对象，只读角色另有明文提醒', () => {
  const text = buildTeamMemberContextText(makeMember({ role: 'executor' }));
  assert.ok(text.includes('M4 攻坚队'));
  assert.ok(text.includes('team_1'));
  assert.ok(text.includes('alpha'));
  assert.ok(text.includes('执行员'));
  assert.ok(text.includes('C:/mock-data/Mile90TeamWorkspaces/team_1/alpha'));
  assert.ok(text.includes('协调员'));
  assert.ok(text.includes('team_wait'));
  // 可写成员不该被告知「你是只读」
  assert.equal(text.includes('全队只读'), false);

  const readonlyText = buildTeamMemberContextText(makeMember({ role: 'verifier' }));
  assert.ok(readonlyText.includes('复核员'));
  assert.ok(readonlyText.includes('只读'));

  const helperText = buildTeamMemberContextText(
    makeMember({ role: 'executor', spawnedByMemberId: 'tm_lead' }),
  );
  assert.ok(helperText.includes('tm_lead'));
});

/**
 * 独立副本的提交指引。
 *
 * 为什么必须有这条文案：合并判据是「有没有新提交」，不是「文件有没有变」。
 * 成员改完就报完成 → 协调员合并被如实拒（「还有未提交的改动」）→ 活看着做完却进不了主仓。
 * 这不是能力缺失（成员本来就能 commit），是**没人告诉它要 commit**。
 *
 * inherit 必须**不含**这条：它共用协调工作区、没有分支可合，讲提交是无效指令。
 */
test('成员职责文案：share/branch 含 git 提交指引，inherit 不含（按工作区模式分岔）', () => {
  const commitHint = 'git commit';

  // share 副本：必须给出提交指引，并说清「不提交会被拒」的因果
  const share = buildTeamMemberContextText(makeMember({ role: 'executor', workspaceMode: 'share' }));
  assert.ok(share.includes('git add'), 'share 成员要被告知 git add');
  assert.ok(share.includes(commitHint), 'share 成员要被告知 git commit');
  assert.ok(share.includes('独立副本'), '要点明它在独立副本里工作');
  assert.ok(share.includes('没有提交'), '要说清不提交的后果，否则成员不知道为什么要做这一步');

  // branch 副本：同样需要
  const branch = buildTeamMemberContextText(makeMember({ role: 'executor', workspaceMode: 'branch' }));
  assert.ok(branch.includes(commitHint));

  // inherit：反向断言——共用工作区没有分支可合，不该出现提交指令
  const inherit = buildTeamMemberContextText(makeMember({ role: 'executor', workspaceMode: 'inherit' }));
  assert.equal(inherit.includes(commitHint), false, 'inherit 成员没有独立分支，不该被要求提交');
  assert.equal(inherit.includes('独立副本'), false);

  // 只读角色优先：它压根不该写文件，提交指引更不能出现（否则自相矛盾）
  const verifier = buildTeamMemberContextText(makeMember({ role: 'verifier', workspaceMode: 'share' }));
  assert.ok(verifier.includes('只读'));
  assert.equal(verifier.includes(commitHint), false, '只读角色不该收到提交指引');

  // 全队只读优先于一切：同理
  const readonlyTeam = buildTeamMemberContextText(
    makeMember({ role: 'executor', workspaceMode: 'share', teamReadonly: true }),
  );
  assert.ok(readonlyTeam.includes('全队只读'));
  assert.equal(readonlyTeam.includes(commitHint), false, '全队只读时不该叫成员去提交');
});

// ---------------------------------------------------------------- n / tasks 批量拉员

test('planAddMembers：单拉保原名、n 派生 -1..-k、tasks 分片各带 brief、互斥与缺参都报错', () => {
  // 单次普通拉员：保留原名（@name 直接叫它）
  assert.deepEqual(planAddMembers({ name: 'worker', brief: '干活' }), [
    { name: 'worker', brief: '干活' },
  ]);

  // n 份同名副本：派生 -1..-k
  assert.deepEqual(planAddMembers({ name: 'worker', brief: '并行改文件', n: 3 }), [
    { name: 'worker-1', brief: '并行改文件' },
    { name: 'worker-2', brief: '并行改文件' },
    { name: 'worker-3', brief: '并行改文件' },
  ]);

  // tasks 分片：每项一名成员，各带自己的 brief
  assert.deepEqual(planAddMembers({ name: 'worker', tasks: ['改 A', '改 B'] }), [
    { name: 'worker-1', brief: '改 A' },
    { name: 'worker-2', brief: '改 B' },
  ]);

  // n 与 tasks 互斥
  assert.throws(() => planAddMembers({ name: 'worker', brief: 'x', n: 2, tasks: ['a'] }), /互斥/);
  // 缺 brief
  assert.throws(() => planAddMembers({ name: 'worker' }), /brief/);
  // 空 tasks
  assert.throws(() => planAddMembers({ name: 'worker', tasks: [] }), /tasks/);
  // 名字里带 @ / 空格会毁掉 @mention 解析
  assert.throws(() => planAddMembers({ name: 'a b', brief: 'x' }), /空格/);
  assert.throws(() => planAddMembers({ name: '@x', brief: 'x' }), /@/);
});

// ---------------------------------------------------------------- cron

test('cron 解析：合法表达式能算出下次触发、非法表达式如实报错、5 年内无触发点返回 null', () => {
  assert.equal(isValidCronExpr('*/5 * * * *'), true);
  assert.equal(isValidCronExpr('0 9 * * 1-5'), true);
  assert.equal(isValidCronExpr('0 9 * *'), false, '4 段不合法');
  assert.equal(isValidCronExpr('61 * * * *'), false, '分不能超过 59');
  assert.equal(isValidCronExpr('0 25 * * *'), false, '时不能超过 23');
  assert.equal(isValidCronExpr('0 0 32 * *'), false, '日不能超过 31');
  assert.equal(isValidCronExpr('0 0 * 13 *'), false, '月不能超过 12');

  // 固定时钟 2026-11-20T02:00:00Z；按本地墙钟算，只断言「严格晚于现在且分钟数匹配」
  const now = clock.nowMs();
  const every5 = nextCronFireAt('*/5 * * * *', now);
  assert.ok(every5 !== null);
  assert.ok(Date.parse(every5) > now);
  assert.equal(new Date(every5).getMinutes() % 5, 0);

  // 每天 09:00：一定是未来的 9 点整
  const daily9 = nextCronFireAt('0 9 * * *', now);
  assert.ok(daily9 !== null);
  assert.equal(new Date(daily9).getHours(), 9);
  assert.equal(new Date(daily9).getMinutes(), 0);
  assert.ok(Date.parse(daily9) > now);

  // 2 月 30 日永远不存在：不瞎猜，返回 null
  assert.equal(nextCronFireAt('0 0 30 2 *', now), null);

  // 越界表达式抛 VALIDATION_ERROR 而不是静默返回 null
  assert.throws(() => nextCronFireAt('99 * * * *', now), (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR');
});

test('cron 周字段：区间含 7 不误报（P1-a 回归），7 与 0 等价，6 段秒字段被拒', () => {
  const now = clock.nowMs();
  // 复核现场：'\b7\b→0' 字符串替换会把 '5-7' 改成 '5-0'，start>end 直接误报「超出范围」。
  // 区间写法是 cron 最常见写法之一，误拒等于功能不可用——这三条钉住回归。
  for (const expr of ['0 9 * * 5-7', '0 9 * * 1-7', '0 9 * * 6-7']) {
    assert.equal(isValidCronExpr(expr), true, `${expr} 应合法`);
    const fireAt = nextCronFireAt(expr, now);
    assert.ok(fireAt !== null, `${expr} 应算得出下次触发`);
    assert.ok(Date.parse(fireAt) > now);
    const weekday = new Date(fireAt).getDay();
    if (expr.endsWith('5-7')) assert.ok([0, 5, 6].includes(weekday), `5-7 应含周日(0)，实得 ${weekday}`);
    if (expr.endsWith('6-7')) assert.ok([0, 6].includes(weekday), `6-7 应含周日(0)，实得 ${weekday}`);
  }

  // 7 与 0 等价：单写 7 也算合法且命中周日
  assert.equal(isValidCronExpr('0 9 * * 7'), true);
  assert.equal(new Date(nextCronFireAt('0 9 * * 7', now)!).getDay(), 0, '7 必须归一为周日');

  // 周字段越界仍要拒
  assert.equal(isValidCronExpr('0 9 * * 8'), false);

  // 6 段（带秒）明确被拒，且报错文案点出「不支持秒字段」
  assert.equal(isValidCronExpr('0 0 9 * * *'), false);
  assert.throws(
    () => nextCronFireAt('0 0 9 * * *', now),
    (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR' && /秒字段/.test(err.message),
  );
});

// ---------------------------------------------------------------- team 工具各动作

test('未建队主会话可列出已保存团队，并透传启动失败回执', async () => {
  const stub = makeTeamStub();
  stub.nonMemberSessionIds.add('main');
  const calls: unknown[] = [];
  const ports = {
    ...stub.ports,
    collaborationCatalog: (sessionId: string) => {
      calls.push(sessionId);
      return { profiles: [], teams: [] };
    },
    collaborationStart: async (input: unknown) => {
      calls.push(input);
      return { session: { id: 'main' } as Session, team: null, status: 'failed' as const, error: '准备失败' };
    },
  };
  const listed = await runTeamTool({ ports }, 'team', { action: 'list_saved' }, ctx('main')) as Record<string, unknown>;
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.catalog, { profiles: [], teams: [] });
  const started = await runTeamTool({ ports }, 'team', {
    action: 'use_roster', template_id: 'roster-1', title: '研发队', request_id: 'request-1',
  }, ctx('main')) as Record<string, unknown>;
  assert.equal(started.ok, false);
  assert.equal((started.result as { error: string }).error, '准备失败');
  assert.deepEqual(calls[1], {
    sessionId: 'main', requestId: 'request-1',
    selection: { kind: 'team', title: '研发队', templateId: 'roster-1' },
  });
});

test('team add 与 set_model 传递稳定档案、职责和完整模型选择', async () => {
  const stub = makeTeamStub();
  let changed: unknown;
  const ports = { ...stub.ports, setMemberModel: (input: Parameters<TeamToolPorts['setMemberModel']>[0]) => {
    changed = input;
    return stub.ports.getStatus('team_1').members[1]!;
  } };
  await runTeamTool({ ports }, 'team', {
    action: 'add', name: 'worker', brief: '执行', profile_id: 'profile-1', duty: '开发',
    provider_id: 'provider-1', model: 'model-1',
  }, ctx());
  assert.equal(stub.added[0]?.profileId, 'profile-1');
  assert.equal(stub.added[0]?.duty, '开发');
  assert.deepEqual(stub.added[0]?.model, { providerId: 'provider-1', modelId: 'model-1' });
  await runTeamTool({ ports }, 'team', {
    action: 'set_model', member: 'beta', preference: 'fast-affordable',
  }, ctx());
  assert.deepEqual(changed, { teamId: 'team_1', memberId: 'tm_beta', modelId: null, model: { preference: 'fast-affordable' } });
});

test('保存团队只预览草稿，执行员不可升格他人团队', async () => {
  const coordinator = makeTeamStub();
  const draft = { name: '研发队', members: [], defaultReadonly: false };
  const ports = { ...coordinator.ports, draftTeamRoster: (id: string) => {
    assert.equal(id, 'team_1');
    return draft;
  } };
  const result = await runTeamTool({ ports }, 'team', { action: 'promote_team' }, ctx()) as Record<string, unknown>;
  assert.deepEqual(result.draft, draft);
  const helper = makeTeamStub({ role: 'executor', enableSubagent: true });
  await assert.rejects(() => runTeamTool({ ports: { ...helper.ports, draftTeamRoster: () => draft } }, 'team', { action: 'promote_team' }, ctx()), /只有协调员/);
});

test('使用稳定档案拉员时从当前会话目录补齐名称和职责', async () => {
  const stub = makeTeamStub();
  const ports = { ...stub.ports, collaborationCatalog: () => ({
    profiles: [{ assetId: 'profile-1', name: '研发', description: '写代码' } as SubagentProfile],
    teams: [],
  }) };
  await runTeamTool({ ports }, 'team', { action: 'add', profile_id: 'profile-1', duty: '审查' }, ctx());
  assert.equal(stub.added[0]?.name, '研发');
  assert.equal(stub.added[0]?.brief, '审查');
  assert.equal(stub.added[0]?.profileId, 'profile-1');
});

test('team status/models：读出花名册与可分配模型；models 无宿主能力时如实报不支持', async () => {
  const stub = makeTeamStub();
  const status = (await runTeamTool({ ports: stub.ports }, 'team', { action: 'status' }, ctx())) as Record<
    string,
    unknown
  >;
  assert.equal(status.ok, true);
  const teamStatus = status.status as TeamStatus;
  assert.equal(teamStatus.team.title, 'M4 攻坚队');
  assert.equal(teamStatus.members.length, 3);

  const models = (await runTeamTool({ ports: stub.ports }, 'team', { action: 'models' }, ctx())) as Record<
    string,
    unknown
  >;
  assert.equal(models.ok, true);
  assert.equal((models.models as unknown[]).length, 1);

  const noModels: TeamToolPorts = { ...stub.ports, listModels: undefined };
  await assert.rejects(
    () => runTeamTool({ ports: noModels }, 'team', { action: 'models' }, ctx()),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
  );
});

test('team add：协调员全参落地（brief/fork/workspace/model/channels/enable_*），批量失败逐条报', async () => {
  const stub = makeTeamStub();
  const result = (await runTeamTool(
    { ports: stub.ports },
    'team',
    {
      action: 'add',
      name: 'worker',
      brief: '并行改 M4 面板',
      role: 'executor',
      workspace: 'share',
      model: 'deepseek-v4-flash',
      fork: 'beta',
      channels: ['main', 'ui'],
      enable_write: true,
      enable_mcp: false,
      enable_subagent: true,
    },
    ctx(),
  )) as Record<string, unknown>;

  assert.equal(result.ok, true);
  assert.equal(stub.added.length, 1);
  const input = stub.added[0]!;
  assert.equal(input.name, 'worker');
  assert.equal(input.brief, '并行改 M4 面板');
  assert.equal(input.role, 'executor');
  assert.equal(input.workspaceMode, 'share');
  assert.equal(input.modelId, 'deepseek-v4-flash');
  // fork 传名不传 id：工具层负责按花名册换 id
  assert.equal(input.forkMemberId, 'tm_beta');
  assert.deepEqual(input.channels, ['main', 'ui']);
  assert.equal(input.enableWrite, true);
  assert.equal(input.enableMcp, false);
  assert.equal(input.enableSubagent, true);
  // 协调员拉的人没有 spawner：归协调员直管
  assert.equal(input.spawnedByMemberId, null);

  // model=inherit 与 workspace 缺省
  await runTeamTool(
    { ports: stub.ports },
    'team',
    { action: 'add', name: 'worker2', brief: 'x', model: 'inherit' },
    ctx(),
  );
  assert.equal(stub.added[1]!.modelId, null);
  assert.equal(stub.added[1]!.workspaceMode, 'inherit');

  // 批量：一条成功一条失败 → 成功项照常返回，失败项如实列出
  const flaky: TeamToolPorts = {
    ...stub.ports,
    addMember: (input) => {
      stub.added.push(input);
      if (input.name.endsWith('-2')) {
        throw new Error('队内重名');
      }
      return makeTeamStub().ports.addMember(input);
    },
  };
  const batch = (await runTeamTool(
    { ports: flaky },
    'team',
    { action: 'add', name: 'worker', brief: '并行', n: 2 },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(batch.ok, true);
  assert.equal((batch.added as unknown[]).length, 1);
  assert.equal((batch.failures as unknown[]).length, 1);

  // 全失败要抛出，而不是返回一个「什么也没发生」的成功
  const allFail: TeamToolPorts = {
    ...stub.ports,
    addMember: () => {
      throw new Error('队列已满');
    },
  };
  await assert.rejects(
    () => runTeamTool({ ports: allFail }, 'team', { action: 'add', name: 'x', brief: 'y' }, ctx()),
    (err) => isCoreError(err) && err.code === 'VALIDATION_ERROR',
  );
});

test('自拉帮手血缘（P2-c）：执行员拉的人必须记在它名下，否则「谁拉的谁管」整条链路失效', async () => {
  // 协调员拉人：无 spawner（归协调员直管，不受「只能管自己拉的」限制）
  const coordinatorStub = makeTeamStub({ role: 'coordinator' });
  await runTeamTool(
    { ports: coordinatorStub.ports },
    'team',
    { action: 'add', name: 'w', brief: 'x' },
    ctx(),
  );
  assert.equal(coordinatorStub.added[0]!.spawnedByMemberId, null);

  // 执行员（开了自拉帮手）拉人：spawnedBy 必须是它自己，否则它连自己拉的都管不了
  const helperStub = makeTeamStub({ role: 'executor', enableSubagent: true });
  await runTeamTool(
    { ports: helperStub.ports },
    'team',
    { action: 'add', name: 'w', brief: 'x' },
    ctx(),
  );
  assert.equal(
    helperStub.added[0]!.spawnedByMemberId,
    helperStub.member.memberId,
    '执行员拉的人必须记在它名下，否则血缘永久是 null、帮手谁都管不了',
  );

  // 批量拉员每一条都要带血缘，不能只有第一条
  const batchStub = makeTeamStub({ role: 'executor', enableSubagent: true });
  await runTeamTool(
    { ports: batchStub.ports },
    'team',
    { action: 'add', name: 'w', brief: 'x', n: 3 },
    ctx(),
  );
  assert.deepEqual(
    batchStub.added.map((item) => item.spawnedByMemberId),
    [batchStub.member.memberId, batchStub.member.memberId, batchStub.member.memberId],
  );
});

test('team add 越权：执行员未开自拉帮手被拒、不能拉第二个协调员、非法角色/工作区被拒', async () => {
  const noHelper = makeTeamStub({ role: 'executor', enableSubagent: false });
  await assert.rejects(
    () => runTeamTool({ ports: noHelper.ports }, 'team', { action: 'add', name: 'x', brief: 'y' }, ctx()),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED' && /执行员/.test(err.message),
  );
  assert.equal(noHelper.added.length, 0);

  const coordinator = makeTeamStub();
  await assert.rejects(
    () =>
      runTeamTool(
        { ports: coordinator.ports },
        'team',
        { action: 'add', name: 'x', brief: 'y', role: 'coordinator' },
        ctx(),
      ),
    /第二个协调员/,
  );
  await assert.rejects(
    () =>
      runTeamTool({ ports: coordinator.ports }, 'team', { action: 'add', name: 'x', brief: 'y', role: 'god' }, ctx()),
    /非法成员角色/,
  );
  await assert.rejects(
    () =>
      runTeamTool({ ports: coordinator.ports }, 'team', { action: 'add', name: 'x', brief: 'y', workspace: 'cloud' }, ctx()),
    /非法工作区模式/,
  );
});

test('team model/kill：热切保历史、kill 清副本；执行员只能动自己拉起的帮手', async () => {
  const stub = makeTeamStub();
  const switched = (await runTeamTool(
    { ports: stub.ports },
    'team',
    { action: 'model', member: 'beta', model: 'deepseek-v4-pro' },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(switched.ok, true);
  const member = switched.member as { modelId: string | null };
  assert.equal(member.modelId, 'deepseek-v4-pro');

  // 回继承：显式 'inherit' → null（下一轮继承协调会话模型）
  const backToInherit = (await runTeamTool(
    { ports: stub.ports },
    'team',
    { action: 'model', member: 'beta', model: 'inherit' },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal((backToInherit.member as { modelId: string | null }).modelId, null);

  // kill 自己拉起的帮手 OK
  const killed = (await runTeamTool(
    { ports: stub.ports },
    'team',
    { action: 'kill', member: 'beta' },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(killed.killed, true);
  assert.deepEqual(stub.killed, ['tm_beta']);

  // 执行员只能管自己拉起的帮手：gamma 不是它拉的 → 拒
  const helper = makeTeamStub({ role: 'executor', enableSubagent: true, memberId: 'tm_1' } as never);
  await assert.rejects(
    () => runTeamTool({ ports: helper.ports }, 'team', { action: 'kill', member: 'gamma' }, ctx()),
    (err) => isCoreError(err) && /不是它拉起的/.test(err.message),
  );

  // 不能终止自己
  await assert.rejects(
    () => runTeamTool({ ports: stub.ports }, 'team', { action: 'kill', member: 'alpha' }, ctx()),
    /不能终止自己/,
  );

  // 目标不存在：报错里带花名册，别让模型瞎猜名字
  await assert.rejects(
    () => runTeamTool({ ports: stub.ports }, 'team', { action: 'model', member: 'nobody', model: 'x' }, ctx()),
    /当前花名册/,
  );
});

test('team title/channel：仅协调员；频道名与 main 冲突、空名都拒', async () => {
  const stub = makeTeamStub();
  const titled = (await runTeamTool(
    { ports: stub.ports },
    'team',
    { action: 'title', title: 'M4 攻坚队（改）' },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(titled.title, 'M4 攻坚队（改）');

  const channel = (await runTeamTool(
    { ports: stub.ports },
    'team',
    { action: 'channel', channel: 'ui', members: ['alpha', 'beta'] },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(channel.ok, true);

  await assert.rejects(
    () => runTeamTool({ ports: stub.ports }, 'team', { action: 'channel', channel: 'main' }, ctx()),
    /main 频道已存在/,
  );

  const executor = makeTeamStub({ role: 'executor', enableSubagent: true });
  await assert.rejects(
    () => runTeamTool({ ports: executor.ports }, 'team', { action: 'title', title: 'x' }, ctx()),
    (err) => isCoreError(err) && /只有协调员/.test(err.message),
  );
});

// ---------------------------------------------------------------- 留言板

test('post_message：默认 main、@mention 解析回传、没 @ 人时明确提醒（不会静默没人被唤醒）', async () => {
  const stub = makeTeamStub();
  const quiet = (await runTeamTool(
    { ports: stub.ports },
    'post_message',
    { text: '我先看一遍 executor.ts' },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(quiet.ok, true);
  assert.equal(quiet.channel, 'main');
  assert.equal(quiet.kind, 'post');
  assert.equal(typeof quiet.note, 'string');
  assert.ok(String(quiet.note).includes('没人会被唤醒'));

  const loud = (await runTeamTool(
    { ports: stub.ports },
    'post_message',
    { text: '@beta 请复核 @tm_x 的改动', channel: 'review' },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(loud.channel, 'review');
  assert.deepEqual(loud.mentions, ['beta', 'tm_x']);
  assert.equal(loud.note, undefined);

  // 私聊：kind=dm、dm_to 落地、忽略 channel
  const dm = (await runTeamTool(
    { ports: stub.ports },
    'post_message',
    { text: '私下说一句', dm_to: 'beta', channel: 'review' },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(dm.kind, 'dm');
  assert.equal(dm.dmTo, 'beta');
  assert.equal(dm.channel, 'main');

  // 私聊不存在的人要报错，别建立一条永远没人收的 DM
  await assert.rejects(
    () => runTeamTool({ ports: stub.ports }, 'post_message', { text: 'x', dm_to: 'nobody' }, ctx()),
    /当前花名册/,
  );
  // 私聊自己
  await assert.rejects(
    () => runTeamTool({ ports: stub.ports }, 'post_message', { text: 'x', dm_to: 'alpha' }, ctx()),
    /不要私聊自己/,
  );
  // 超长与空正文
  await assert.rejects(
    () => runTeamTool({ ports: stub.ports }, 'post_message', { text: 'x'.repeat(32_001) }, ctx()),
    /32000/,
  );
  await assert.rejects(() => runTeamTool({ ports: stub.ports }, 'post_message', { text: '   ' }, ctx()), /text/);
});

test('read_board：since 增量、seqs 精确取、limit 上限、status 分支与空板提示', async () => {
  const stub = makeTeamStub();
  for (let i = 1; i <= 5; i += 1) {
    stub.messages.push(makeBoardMessage(i));
  }

  const incremental = (await runTeamTool(
    { ports: stub.ports },
    'read_board',
    { since: 2 },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal((incremental.messages as BoardMessage[]).length, 3);
  assert.equal(incremental.nextSince, 5);
  assert.equal(incremental.headSeq, 5);

  const exact = (await runTeamTool({ ports: stub.ports }, 'read_board', { seqs: [1, 4] }, ctx())) as Record<
    string,
    unknown
  >;
  assert.deepEqual(
    (exact.messages as BoardMessage[]).map((m) => m.seq),
    [1, 4],
  );

  const statusBranch = (await runTeamTool({ ports: stub.ports }, 'read_board', { status: true }, ctx())) as Record<
    string,
    unknown
  >;
  assert.equal((statusBranch.status as TeamStatus).team.title, 'M4 攻坚队');
  assert.ok(String(statusBranch.note).includes('不含留言'));

  const empty = (await runTeamTool({ ports: stub.ports }, 'read_board', { since: 99 }, ctx())) as Record<
    string,
    unknown
  >;
  assert.deepEqual(empty.messages, []);
  assert.ok(String(empty.note).includes('没有新留言'));

  await assert.rejects(
    () => runTeamTool({ ports: stub.ports }, 'read_board', { limit: 500 }, ctx()),
    /上限 200/,
  );
  await assert.rejects(() => runTeamTool({ ports: stub.ports }, 'read_board', { seqs: [] }, ctx()), /非空/);
});

test('私聊可见性（P1-c）：成员读板走带身份通道——自己的私聊读得到、别人的私聊读不到', async () => {
  // 场景：beta 私聊 alpha；gamma 也私聊 alpha；alpha 自己私聊 beta。
  // alpha 是协调员（管理角色，看全量）时全都能看到——所以这里用**执行员视角**验隐私。
  const makeCase = (role: TeamMemberRole) => {
    const stub = makeTeamStub({ role });
    stub.messages.push(
      makeBoardMessage(1, { kind: 'dm', sender: 'beta', dmTo: 'alpha', text: 'beta 找 alpha' }),
      makeBoardMessage(2, { kind: 'dm', sender: 'gamma', dmTo: 'beta', text: 'gamma 找 beta（与 alpha 无关）' }),
      makeBoardMessage(3, { kind: 'dm', sender: 'alpha', dmTo: 'beta', text: 'alpha 找 beta' }),
      makeBoardMessage(4, { sender: 'beta', text: '@alpha 公开留言', mentions: ['alpha'] }),
    );
    return stub;
  };

  // 执行员 alpha：只应看到「发给自己的」+「自己发的」+ 公开留言，看不到 gamma→beta
  const executorView = makeCase('executor');
  const read = (await runTeamTool(
    { ports: executorView.ports },
    'read_board',
    {},
    ctx(),
  )) as Record<string, unknown>;
  const seqs = (read.messages as BoardMessage[]).map((m) => m.seq).sort();
  assert.deepEqual(seqs, [1, 3, 4], '执行员应只看到自己的私聊与公开留言，读到别人的私聊即隐私泄漏');

  // 协调员 alpha：管理角色看全量
  const coordinatorView = makeCase('coordinator');
  const all = (await runTeamTool(
    { ports: coordinatorView.ports },
    'read_board',
    {},
    ctx(),
  )) as Record<string, unknown>;
  assert.equal((all.messages as BoardMessage[]).length, 4, '协调员需看全量才能向用户汇总');

  // 宿主没实现带身份读取 → 退回 fail-closed（零 dm），绝不默认全给
  const noViewerPort: TeamToolPorts = { ...executorView.ports, readBoardAs: undefined };
  const fallback = (await runTeamTool(
    { ports: noViewerPort },
    'read_board',
    {},
    ctx(),
  )) as Record<string, unknown>;
  const fallbackSeqs = (fallback.messages as BoardMessage[]).map((m) => m.seq);
  assert.deepEqual(fallbackSeqs, [4], '缺带身份读取时只能给公开留言（fail-closed）');
});

test('team_wait 唤醒（P2-c）：私聊发给睡着的人必须唤醒它，且不能顺带漏别人的私聊', async () => {
  const stub = makeTeamStub({ role: 'executor' });
  // 一条发给 alpha 的私聊：team_wait 必须看见它并拒绝睡下
  stub.messages.push(
    makeBoardMessage(1, { kind: 'dm', sender: 'beta', dmTo: 'alpha', text: '快醒醒' }),
  );
  const woke = (await runTeamTool(
    { ports: stub.ports, clock },
    'team_wait',
    { since: 0 },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(woke.parked, false, '有发给自己的私聊时不能睡下');
  assert.deepEqual((woke.messages as BoardMessage[]).map((m) => m.seq), [1]);
  assert.equal(stub.parked.length, 0);

  // 别人的私聊不构成对自己的唤醒：照常睡下
  const other = makeTeamStub({ role: 'executor' });
  other.messages.push(
    makeBoardMessage(1, { kind: 'dm', sender: 'beta', dmTo: 'gamma', text: '与你无关' }),
  );
  const slept = (await runTeamTool(
    { ports: other.ports, clock },
    'team_wait',
    { since: 0 },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(slept.parked, true, '别人的私聊不该把无关成员唤醒');
  assert.deepEqual(other.parked, [{ memberId: 'tm_1', since: 0, mentionsOnly: true }]);
});

test('send_message：定向私聊收件人必填，且落地为 dm', async () => {
  const stub = makeTeamStub();
  const result = (await runTeamTool(
    { ports: stub.ports },
    'send_message',
    { to: 'beta', text: '先做 A 再做 B' },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(result.ok, true);
  assert.equal(result.to, 'beta');
  assert.equal(stub.posted.at(-1)?.dmTo, 'beta');
  assert.equal(stub.posted.at(-1)?.sender, 'alpha');

  await assert.rejects(() => runTeamTool({ ports: stub.ports }, 'send_message', { text: 'x' }, ctx()), /to/);
  await assert.rejects(
    () => runTeamTool({ ports: stub.ports }, 'send_message', { to: 'alpha', text: 'x' }, ctx()),
    /不要给自己发私聊/,
  );
});

// ---------------------------------------------------------------- team_wait

test('team_wait：不该睡过已到的那条（有 pending 就先返回）；无 pending 才真睡下且零消耗', async () => {
  const stub = makeTeamStub();

  // 情形 A：since 之后已有 @自己的留言 → 不能 park，直接把留言给回去
  stub.messages.push(makeBoardMessage(3, { text: '@alpha 复核一下', mentions: ['alpha'] }));
  const pending = (await runTeamTool(
    { ports: stub.ports, clock },
    'team_wait',
    { since: 1 },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(pending.parked, false);
  assert.equal((pending.messages as BoardMessage[]).length, 1);
  assert.equal(stub.parked.length, 0, '有 pending 时绝不能睡下把消息睡过去');

  // 情形 B：只有 @别人的留言 → 按 mentions_only 睡下
  const stub2 = makeTeamStub();
  stub2.messages.push(makeBoardMessage(4, { text: '@beta 你去做', mentions: ['beta'] }));
  const parked = (await runTeamTool(
    { ports: stub2.ports, clock },
    'team_wait',
    { since: 1 },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(parked.parked, true);
  assert.equal(parked.kind, 'team_wait_park');
  assert.equal(parked.mentionsOnly, true);
  assert.deepEqual(stub2.parked, [{ memberId: 'tm_1', since: 1, mentionsOnly: true }]);

  // 情形 C：mentions_only=false → 任何新留言都算 pending
  const stub3 = makeTeamStub();
  stub3.messages.push(makeBoardMessage(5, { text: '@beta 你去做', mentions: ['beta'] }));
  const anyPending = (await runTeamTool(
    { ports: stub3.ports, clock },
    'team_wait',
    { since: 1, mentions_only: false },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(anyPending.parked, false);
  assert.equal(stub3.parked.length, 0);

  // 情形 D：私聊直达也算唤醒
  const stub4 = makeTeamStub();
  stub4.messages.push(
    makeBoardMessage(6, { kind: 'dm', dmTo: 'alpha', text: '私事找你', mentions: [] }),
  );
  const dmPending = (await runTeamTool(
    { ports: stub4.ports, clock },
    'team_wait',
    { since: 1 },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(dmPending.parked, false);

  // 缺 since 必须报错，不允许「默认睡到最新」把当天任务睡没
  await assert.rejects(() => runTeamTool({ ports: stub.ports, clock }, 'team_wait', {}, ctx()), /since/);
});

// ---------------------------------------------------------------- schedule

test('schedule：一次性算好 nextFireAt、cron 接受 AGY 同名参数、互斥与专参校验', async () => {
  const stub = makeTeamStub();
  const once = (await runTeamTool(
    { ports: stub.ports, clock },
    'schedule',
    { DurationSeconds: 120, target: 'beta' },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(once.ok, true);
  const onceTimer = stub.timers[0]!;
  assert.equal(onceTimer.kind, 'once');
  assert.equal(onceTimer.durationSeconds, 120);
  assert.equal(onceTimer.cronExpr, null);
  assert.equal(onceTimer.targetMemberId, 'beta');
  assert.equal(onceTimer.nextFireAt, new Date(clock.nowMs() + 120_000).toISOString());

  // 蛇形写法等价
  const cron = (await runTeamTool(
    { ports: stub.ports, clock },
    'schedule',
    { cron: '*/10 * * * *', MaxIterations: 5, IsDaemon: true, ExactTiming: true },
    ctx(),
  )) as Record<string, unknown>;
  assert.equal(cron.ok, true);
  const cronTimer = stub.timers[1]!;
  assert.equal(cronTimer.kind, 'cron');
  assert.equal(cronTimer.cronExpr, '*/10 * * * *');
  assert.equal(cronTimer.maxIterations, 5);
  assert.equal(cronTimer.isDaemon, true);
  assert.equal(cronTimer.exactTiming, true);
  assert.equal(cronTimer.targetMemberId, null, '不给 target 就唤醒协调员');
  assert.ok(Date.parse(cronTimer.nextFireAt) > clock.nowMs());

  // 缺省 max_iterations / is_daemon 时：cron 的「重复到何时」只由 max_iterations 决定
  // 仅原样透传字段。is_daemon 语义是「任务收口后是否继续」，当前无收口事件源，
  // 所以它即使缺省为 false 也**不能**让 cron 变成只响一次——回归防线在服务层用例里，
  // 这里只钉「参数被如实透传、没有被工具层偷偷改写」。
  await runTeamTool(
    { ports: stub.ports, clock },
    'schedule',
    { cron: '0 9 * * *' },
    ctx(),
  );
  assert.equal(stub.timers[2]!.maxIterations, null, '不给 max_iterations = 不设终结，一直按表达式重复');
  assert.equal(stub.timers[2]!.kind, 'cron');

  // 两种都给 → 互斥
  await assert.rejects(
    () =>
      runTeamTool(
        { ports: stub.ports, clock },
        'schedule',
        { duration_seconds: 10, cron: '* * * * *' },
        ctx(),
      ),
    /互斥/,
  );
  // 都不给
  await assert.rejects(() => runTeamTool({ ports: stub.ports, clock }, 'schedule', {}, ctx()), /duration_seconds/);
  // once 带 cron 专属参数 → 明确拒绝，不静默忽略
  await assert.rejects(
    () =>
      runTeamTool(
        { ports: stub.ports, clock },
        'schedule',
        { duration_seconds: 10, max_iterations: 3 },
        ctx(),
      ),
    /只对 cron 有效/,
  );
  await assert.rejects(
    () =>
      runTeamTool(
        { ports: stub.ports, clock },
        'schedule',
        { cron: '0 9 * * *', timer_condition: 'any' },
        ctx(),
      ),
    /只对一次性定时器有效/,
  );
  // 非法 cron 在落库前就报错
  await assert.rejects(
    () => runTeamTool({ ports: stub.ports, clock }, 'schedule', { cron: '0 9 * *' }, ctx()),
    /5 段/,
  );
  // target 不存在
  await assert.rejects(
    () => runTeamTool({ ports: stub.ports, clock }, 'schedule', { duration_seconds: 5, target: 'nobody' }, ctx()),
    /当前花名册/,
  );
});

// ---------------------------------------------------------------- 非团队成员 / 无宿主能力

test('非团队成员与无团队能力都是如实报错，不是静默通过', async () => {
  const stub = makeTeamStub();
  stub.nonMemberSessionIds.add('sess_outsider');

  await assert.rejects(
    () => runTeamTool({ ports: stub.ports }, 'read_board', {}, ctx('sess_outsider')),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED' && /不在任何团队/.test(err.message),
  );
  await assert.rejects(
    () => runTeamTool({ ports: null }, 'read_board', {}, ctx()),
    (err) => isCoreError(err) && err.code === 'UNSUPPORTED',
  );
  assert.equal(stub.ports.resolveMemberContext('sess_outsider'), null);
  assert.notEqual(stub.ports.resolveMemberContext('sess_self'), null);
});

// ---------------------------------------------------------------- executor 集成（schema 裁剪 + 分发硬拒 + 写地板）

function makeExecutorHarness(
  teamRole: TeamMemberRole,
  options: {
    readonly?: boolean;
    enableWrite?: boolean;
    teamWriteGuard?: (sessionId: string) => string | null;
    omitTools?: () => readonly string[];
  } = {},
) {
  const testCtx = createIsolatedTestContext('jsll-team-tools-');
  const storage = new SqliteStorage({
    dataDir: testCtx.dataDir,
    workspaceRoots: [testCtx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const service = new SessionService({ storage, clock, processId: 'proc_team_tools' });
  const coordinator = service.createSession({
    title: '协调会话',
    workspaceRoot: testCtx.workspaceDir,
    permissionMode: 'ask',
  });
  const memberSession = storage.createSession({
    title: '成员会话',
    workspaceRoot: testCtx.workspaceDir,
    permissionMode: 'ask',
    kind: 'member',
    parentSessionId: coordinator.id,
  });

  const stub = makeTeamStub({
    role: teamRole,
    teamReadonly: options.readonly ?? false,
    enableWrite: options.enableWrite ?? true,
  });
  stub.nonMemberSessionIds.add(coordinator.id);

  const policy = { storageDir: testCtx.dataDir, dbPath: storage.getStorageMeta().dbPath };
  const executor = createToolExecutor({
    service,
    policy,
    clock,
    team: stub.ports,
    ...(options.teamWriteGuard ? { teamWriteGuard: options.teamWriteGuard } : {}),
    ...(options.omitTools ? { omitTools: options.omitTools } : {}),
  });

  return { testCtx, storage, executor, stub, coordinator, memberSession, policy };
}

test('executor.getSchemas：成员按角色拿到团队工具，普通会话与团队无关时零团队工具', () => {
  const h = makeExecutorHarness('coordinator');
  try {
    const memberSchemas = h.executor
      .getSchemas({ sessionId: h.memberSession.id, includeUnsupported: true })
      .map((s) => s.name as string);
    assert.ok(memberSchemas.includes('team'));
    assert.ok(memberSchemas.includes('post_message'));
    assert.ok(memberSchemas.includes('read_board'));
    assert.ok(memberSchemas.includes('team_wait'));
    assert.ok(memberSchemas.includes('send_message'));
    assert.ok(memberSchemas.includes('schedule'));

    // 普通会话（已在 nonMemberSessionIds）→ 一个团队工具都不给
    const plainSchemas = h.executor
      .getSchemas({ sessionId: h.coordinator.id, includeUnsupported: true })
      .map((s) => s.name as string);
    assert.equal(plainSchemas.some((name) => name.startsWith('team')), false);
    assert.equal(plainSchemas.includes('post_message'), false);
    // 普通会话也不该被剥写工具
    assert.ok(plainSchemas.includes('write_file'));

    // 不传 sessionId：拿不到团队工具（宿主忘传就是静默降级，这里钉死行为）
    const anon = h.executor.getSchemas({ includeUnsupported: true }).map((s) => s.name as string);
    assert.equal(anon.some((name) => name.startsWith('team')), false);
  } finally {
    h.storage.close();
    h.testCtx.cleanup();
  }
});

test('executor.getSchemas：复核员剥写工具与 plan/提问，叙述者只剩 read_board', () => {
  const verifier = makeExecutorHarness('verifier');
  try {
    const names = verifier.executor
      .getSchemas({ sessionId: verifier.memberSession.id, includeUnsupported: true })
      .map((s) => s.name as string);
    for (const name of ['write_file', 'edit_file', 'delete_file', 'run_command']) {
      assert.equal(names.includes(name), false, `复核员不该拿到 ${name}`);
    }
    assert.equal(names.includes('ask_user_question'), false);
    assert.equal(names.includes('exit_plan_mode'), false);
    assert.equal(names.includes('post_message'), true);
    assert.equal(names.includes('read_board'), true);
    assert.equal(names.includes('team'), false, '复核员不能拉人');
  } finally {
    verifier.storage.close();
    verifier.testCtx.cleanup();
  }

  const narrator = makeExecutorHarness('narrator');
  try {
    const names = narrator.executor
      .getSchemas({ sessionId: narrator.memberSession.id, includeUnsupported: true })
      .map((s) => s.name as string);
    assert.equal(names.includes('read_board'), true);
    assert.equal(names.includes('post_message'), false);
    assert.equal(names.includes('team_wait'), false);
    assert.equal(names.includes('write_file'), false);
  } finally {
    narrator.storage.close();
    narrator.testCtx.cleanup();
  }
});

test('executor.executeTool：剥了 schema 也要硬拒——复核员写文件/命令在进 gate 前就被拦，磁盘零变化', async () => {
  const h = makeExecutorHarness('verifier');
  try {
    const turn = h.storage.createTurn({
      id: 'turn_verifier',
      sessionId: h.memberSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const target = path.join(h.testCtx.workspaceDir, 'should-not-exist.ts');

    // 硬调 write_file：拒绝以工具结果回到模型（不是审批拒绝，也不是静默成功），磁盘零变化
    const writeDenied = (await h.executor.executeTool(
      'write_file',
      { path: 'should-not-exist.ts', content: 'boom' },
      { sessionId: h.memberSession.id, turnId: turn.id, callId: 'call_w' },
    )) as Record<string, unknown>;
    assert.equal(writeDenied.ok, false);
    assert.equal(writeDenied.code, 'UNSUPPORTED');
    assert.ok(String(writeDenied.message).includes('只读'));
    assert.equal(fs.existsSync(target), false);

    // 硬调 run_command 同样被拦
    const commandDenied = (await h.executor.executeTool(
      'run_command',
      { command: 'node', args: ['-v'] },
      { sessionId: h.memberSession.id, turnId: turn.id, callId: 'call_c' },
    )) as Record<string, unknown>;
    assert.equal(commandDenied.ok, false);
    assert.equal(commandDenied.code, 'UNSUPPORTED');

    // 只读地板不误伤读工具：先放一个真文件，复核员照常读得到
    fs.writeFileSync(path.join(h.testCtx.workspaceDir, 'readable.ts'), 'export const ok = 1;\n', 'utf8');
    const read = (await h.executor.executeTool(
      'read_file',
      { path: 'readable.ts' },
      { sessionId: h.memberSession.id, turnId: turn.id, callId: 'call_r' },
    )) as Record<string, unknown>;
    assert.equal(read.ok, true);
    assert.ok(String(read.content).includes('export const ok = 1;'));
  } finally {
    h.storage.close();
    h.testCtx.cleanup();
  }
});

test('executor.executeTool：团队工具按 sessionId 查角色硬拒（复核员调 team add）；全队只读拦协调员写', async () => {
  const verifier = makeExecutorHarness('verifier');
  try {
    const turn = verifier.storage.createTurn({
      id: 'turn_v2',
      sessionId: verifier.memberSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const denied = (await verifier.executor.executeTool(
      'team',
      { action: 'add', name: 'x', brief: 'y' },
      { sessionId: verifier.memberSession.id, turnId: turn.id, callId: 'call_team' },
    )) as Record<string, unknown>;
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'UNSUPPORTED');
    assert.ok(String(denied.message).includes('复核员'));
    assert.equal(verifier.stub.added.length, 0);
  } finally {
    verifier.storage.close();
    verifier.testCtx.cleanup();
  }

  // 全队只读：协调员也不能写
  const readonlyTeam = makeExecutorHarness('coordinator', { readonly: true });
  try {
    const turn = readonlyTeam.storage.createTurn({
      id: 'turn_ro',
      sessionId: readonlyTeam.memberSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const writeDenied = (await readonlyTeam.executor.executeTool(
      'write_file',
      { path: 'blocked.ts', content: 'x' },
      { sessionId: readonlyTeam.memberSession.id, turnId: turn.id, callId: 'call_ro' },
    )) as Record<string, unknown>;
    assert.equal(writeDenied.ok, false);
    assert.ok(String(writeDenied.message).includes('全队只读'));
    assert.equal(fs.existsSync(path.join(readonlyTeam.testCtx.workspaceDir, 'blocked.ts')), false);

    // 但团队工具本身照常可用（只读不是禁言）
    const board = (await readonlyTeam.executor.executeTool(
      'read_board',
      {},
      { sessionId: readonlyTeam.memberSession.id, turnId: turn.id, callId: 'call_board' },
    )) as Record<string, unknown>;
    assert.equal(board.ok, true);
  } finally {
    readonlyTeam.storage.close();
    readonlyTeam.testCtx.cleanup();
  }
});

test('executor.executeTool：正常成员（协调员）经真实执行器调 post_message 真的落进 stub', async () => {
  const h = makeExecutorHarness('coordinator');
  try {
    const turn = h.storage.createTurn({
      id: 'turn_ok',
      sessionId: h.memberSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const posted = (await h.executor.executeTool(
      'post_message',
      { text: '@beta 请开始复核', channel: 'review' },
      { sessionId: h.memberSession.id, turnId: turn.id, callId: 'call_post' },
    )) as Record<string, unknown>;
    assert.equal(posted.ok, true);
    assert.equal(h.stub.posted.length, 1);
    assert.equal(h.stub.posted[0]!.sender, 'alpha');
    assert.equal(h.stub.posted[0]!.channel, 'review');

    // 普通会话硬调团队工具：明确「不在任何团队」，不伪造结果
    const notMember = (await h.executor.executeTool(
      'read_board',
      {},
      { sessionId: h.coordinator.id, turnId: turn.id, callId: 'call_nb' },
    )) as Record<string, unknown>;
    assert.equal(notMember.ok, false);
    assert.equal(notMember.code, 'UNSUPPORTED');
    assert.ok(String(notMember.message).includes('不在任何团队'));
  } finally {
    h.storage.close();
    h.testCtx.cleanup();
  }
});

test('全队只读闸内第二道地板（切片 2 能力缝）：teamWriteGuard 在 ExecutionGate 内部再拦一次', async () => {
  // 第一道（executor 层）故意失效：把 stub 成员设成「可写、非只读角色」，
  // 让 executor 的 explainTeamToolDenial 放行；只有闸内那道还在。
  // 这样才证明得清——如果闸里没接线，这次写就会真的落盘。
  const guardCalls: string[] = [];
  const h = makeExecutorHarness('executor', {
    enableWrite: true,
    readonly: false,
    teamWriteGuard: (sessionId) => {
      guardCalls.push(sessionId);
      return sessionId === 'MARK_TEAM_READONLY' ? '团队当前是全队只读' : null;
    },
  });
  try {
    const turn = h.storage.createTurn({
      id: 'turn_guard',
      sessionId: h.memberSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const target = path.join(h.testCtx.workspaceDir, 'gate-blocked.ts');

    // 闸内守卫放行 → 走到正常审批路径。ask 档 + 无审批应答器 = fail-closed 拒绝，
    // 表现为**抛出** APPROVAL_DENIED（审批拒绝是致命码，会中断本轮，不当工具结果返回）。
    // 关键断言是守卫被真的调用了，且用的是本次会话 id。
    await assert.rejects(
      () =>
        h.executor.executeTool(
          'write_file',
          { path: 'gate-blocked.ts', content: 'x' },
          { sessionId: h.memberSession.id, turnId: turn.id, callId: 'call_g1' },
        ),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.deepEqual(guardCalls, [h.memberSession.id], '闸内守卫必须按本次 sessionId 被调用');
    assert.equal(fs.existsSync(target), false, '守卫放行也只是进入审批，无审批器时不得落盘');

    // 换成守卫拒绝：拒绝理由必须出现在结果里，磁盘仍零变化
    const denying = makeExecutorHarness('executor', {
      enableWrite: true,
      teamWriteGuard: () => '团队当前是全队只读',
    });
    try {
      const t2 = denying.storage.createTurn({
        id: 'turn_guard2',
        sessionId: denying.memberSession.id,
        providerId: 'deepseek',
        modelId: 'deepseek-chat',
      });
      // 闸内拒绝同样是审批类拒绝（APPROVAL_DENIED）→ 抛出，理由带在 message 里
      await assert.rejects(
        () =>
          denying.executor.executeTool(
            'write_file',
            { path: 'gate-blocked.ts', content: 'x' },
            { sessionId: denying.memberSession.id, turnId: t2.id, callId: 'call_g2' },
          ),
        (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED' && /全队只读/.test(err.message),
      );
      assert.equal(
        fs.existsSync(path.join(denying.testCtx.workspaceDir, 'gate-blocked.ts')),
        false,
      );
    } finally {
      denying.storage.close();
      denying.testCtx.cleanup();
    }
  } finally {
    h.storage.close();
    h.testCtx.cleanup();
  }
});

test('工具白名单（设置页）：关掉的工具两头都封——清单里没有、硬调也拒', async () => {
  // 模拟「用户关了 read_file 与 run_command」：provider 是函数，所以运行期改设置立即生效。
  const disabled = new Set(['read_file', 'run_command']);
  const h = makeExecutorHarness('executor', { omitTools: () => [...disabled] });
  try {
    const names = h.executor
      .getSchemas({ sessionId: h.memberSession.id, includeUnsupported: true })
      .map((s) => s.name as string);
    assert.equal(names.includes('read_file'), false, '关掉的工具不该出现在清单里');
    assert.equal(names.includes('run_command'), false);
    // 没关的照旧在
    assert.ok(names.includes('list_dir'));
    assert.ok(names.includes('post_message'), '团队工具不该被设置误伤');

    const turn = h.storage.createTurn({
      id: 'turn_disable',
      sessionId: h.memberSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    // 硬调（模型拼出来的 tool_call）必须被拒：只关入口不关后门＝假生效
    const denied = (await h.executor.executeTool(
      'read_file',
      { path: 'x.txt' },
      { sessionId: h.memberSession.id, turnId: turn.id, callId: 'call_dis1' },
    )) as Record<string, unknown>;
    assert.equal(denied.ok, false);
    assert.equal(denied.code, 'UNSUPPORTED');
    assert.ok(String(denied.message).includes('设置中被关闭'));

    // 热变更：把 read_file 放开，清单立刻恢复（不是等重启）
    disabled.delete('read_file');
    const after = h.executor
      .getSchemas({ sessionId: h.memberSession.id, includeUnsupported: true })
      .map((s) => s.name as string);
    assert.ok(after.includes('read_file'), '设置变更必须立即生效，不能等到重启');
  } finally {
    h.storage.close();
    h.testCtx.cleanup();
  }
});

test('工具白名单：provider 抛错不让执行器连带炸掉（容错按空名单处理）', () => {
  const h = makeExecutorHarness('executor', {
    omitTools: () => {
      throw new Error('settings 文件损坏');
    },
  });
  try {
    const names = h.executor
      .getSchemas({ sessionId: h.memberSession.id, includeUnsupported: true })
      .map((s) => s.name as string);
    // 容错：名单读不出来时按「没关」处理，工具照常可用（不能因为设置坏了把全仓工具封死）
    assert.ok(names.includes('read_file'));
    assert.ok(names.includes('run_command'));
  } finally {
    h.storage.close();
    h.testCtx.cleanup();
  }
});

/**
 * 成员提问的**分发层**拒绝（真机不可达，只能由单测覆盖）。
 *
 * 为什么必须单独有这条：真机上成员根本看不到 `ask_user_question`（schema 已剥），
 * 模型不会去调它，所以第二层永远不会被自然触发——e2e 在 #233 明确登记了这个盲区。
 * 若只测「schema 里没有」，第二层就是**无人验证的死代码**：哪天有人把
 * `explainTeamToolDenial` 里那条删掉，全部真机与既有单测都照样绿。
 *
 * 所以这里绕开 schema，直接经 `executeTool` 真入口硬调，模拟「模型硬拼一个 tool_call」。
 */
test('成员提问分发层拒绝（真机不可达）：硬调 ask_user_question 被拒并引导走留言板', async () => {
  const h = makeExecutorHarness('executor');
  try {
    const turn = h.storage.createTurn({
      id: 'turn_ask',
      sessionId: h.memberSession.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    // 先证明第一层确实剥掉了（否则这条测的就不是「硬调」而是「正常调用」）
    const names = h.executor
      .getSchemas({ sessionId: h.memberSession.id, includeUnsupported: true })
      .map((s) => s.name as string);
    assert.equal(names.includes('ask_user_question'), false, '前提：成员清单里本就没有这个工具');

    // 硬调：schema 没有也照样打进来
    const denied = (await h.executor.executeTool(
      'ask_user_question',
      { questions: [{ question: '用 A 还是 B？', options: [{ label: 'A' }, { label: 'B' }] }] },
      { sessionId: h.memberSession.id, turnId: turn.id, callId: 'call_ask' },
    )) as Record<string, unknown>;
    assert.equal(denied.ok, false, '硬调必须被拒，不能静默放行');
    assert.equal(denied.code, 'UNSUPPORTED');
    assert.ok(
      String(denied.message).includes('post_message') || String(denied.message).includes('留言板'),
      '拒绝理由必须给出可行动的替代路径（走留言板 @协调员），不能只说「不行」',
    );

    // 反证：协调员保留提问通道（不能把这条禁令误伤到用户会话）
    assert.equal(
      explainTeamToolDenial(makeMember({ role: 'coordinator' }), 'ask_user_question'),
      null,
      '协调员必须保留直接提问能力',
    );
  } finally {
    h.storage.close();
    h.testCtx.cleanup();
  }
});

test('只读外部目录：覆写、追加、编辑和删除均须审批，拒绝后原件不变', async () => {
  const testCtx = createIsolatedTestContext('jsll-extra-root-');
  const outside = path.join(testCtx.rootDir, 'outside-docs');
  fs.mkdirSync(outside, { recursive: true });
  const existing = path.join(outside, 'note.txt');
  fs.writeFileSync(existing, '原始内容：不该被改\n', 'utf8');
  const beforeBytes = fs.readFileSync(existing);

  // 白名单目录只读、且白名单根在会话工作区之外（正是要验的场景）
  const policy = {
    storageDir: testCtx.dataDir,
    dbPath: path.join(testCtx.dataDir, 'jiushililu.db'),
    extraRoots: [outside],
  };
  const storage = new SqliteStorage({
    dataDir: testCtx.dataDir,
    workspaceRoots: [testCtx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const requests: Array<{ callId: string; pathTier?: string; grantAccess?: string }> = [];
  const service = new SessionService({ storage, clock, approvalPort: { async requestApproval(request) {
    requests.push(request);
    return { approvalId: request.id, sessionId: request.sessionId, actionDigest: request.action.actionDigest,
      decision: 'denied', decidedByProcessId: 'test', decidedAt: clock.nowIso(), reason: '拒绝测试操作' };
  } } });
  const session = service.createSession({ workspaceRoot: testCtx.workspaceDir, permissionMode: 'ask' });
  const executor = createToolExecutor({ service, policy, clock });
  try {
    const operations = [
      ['write_file', { path: existing, content: '篡改' }],
      ['write_file', { path: existing, content: '追加', mode: 'append' }],
      ['edit_file', { path: existing, oldText: '原始', newText: '改掉' }],
      ['delete_file', { path: existing }],
      ['write_file', { path: 'inside.txt', content: 'ok' }],
    ] as const;
    for (const [index, [tool, args]] of operations.entries()) {
      const id = `turn-external-${index}`;
      storage.createTurn({ id, sessionId: session.id, providerId: 'p', modelId: 'm' });
      await assert.rejects(executor.executeTool(tool, args, { sessionId: session.id, turnId: id, callId: id }),
        (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED');
      assert.equal(requests.at(-1)?.callId, id);
      assert.equal(requests.at(-1)?.pathTier, index < 4 ? 'L2' : 'L3');
      assert.equal(requests.at(-1)?.grantAccess, 'rw');
      assert.deepEqual(fs.readFileSync(existing), beforeBytes);
    }
    assert.equal(requests.length, operations.length);
    assert.equal(fs.existsSync(path.join(testCtx.workspaceDir, 'inside.txt')), false);
  } finally {
    storage.close();
    testCtx.cleanup();
  }
});

/**
 * 白名单目录**读**必须通（P0 回归防线）。
 *
 * 这条单独成例，是因为它是被漏掉很久的那一块：先前全仓只有 gate 层与 ipc 预览的读用例，
 * 两条都绕过了 `safeReadFileWithHandle`，所以「加白名单反而读不了」能藏到切片 8 前。
 * 必须走真工具入口（`executeTool('read_file')`）才算验到。
 *
 * 依赖：`isCrossWorkspace` 只表示「是否真在工作区内」，不能因白名单变 false
 * （否则 Win32 守卫会改用会话工作区当根，外部路径祖先逃逸 → 致命 APPROVAL_MISMATCH）。
 * 若 core-kernel 的修复回退，这条会立刻红——这就是它存在的意义。
 */
test('可访问目录可读（P0 回归）：read_file 打白名单目录必须成功，不能抛致命 APPROVAL_MISMATCH', async () => {
  const testCtx = createIsolatedTestContext('jsll-extra-root-read-');
  const outside = path.join(testCtx.rootDir, 'outside-docs');
  fs.mkdirSync(outside, { recursive: true });
  const docPath = path.join(outside, 'readable.md');
  fs.writeFileSync(docPath, '# 外部资料\n外部内容\n', 'utf8');

  const policy = {
    storageDir: testCtx.dataDir,
    dbPath: path.join(testCtx.dataDir, 'jiushililu.db'),
    extraRoots: [outside],
  };
  const storage = new SqliteStorage({
    dataDir: testCtx.dataDir,
    workspaceRoots: [testCtx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const service = new SessionService({ storage, clock, processId: 'proc_extra_root_read' });
  const session = service.createSession({
    title: '白名单可读',
    workspaceRoot: testCtx.workspaceDir,
    permissionMode: 'ask',
  });
  const turn = storage.createTurn({
    id: 'turn_extra_read',
    sessionId: session.id,
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
  });
  const executor = createToolExecutor({ service, policy, clock });

  try {
    let result: Record<string, unknown>;
    try {
      result = (await executor.executeTool(
        'read_file',
        { path: docPath },
        { sessionId: session.id, turnId: turn.id, callId: 'call_rd_out' },
      )) as Record<string, unknown>;
    } catch (err) {
      // 致命码会掐断整轮——把码打出来，避免下次只看到一句「Missing expected rejection/值不等」
      throw new Error(
        `白名单目录读失败：${(err as { code?: string }).code ?? 'NO_CODE'} — ${(err as Error).message}`,
        { cause: err },
      );
    }
    assert.equal(result.ok, true, '白名单目录必须能读，这是这个设置的全部意义');
    assert.ok(String(result.content).includes('外部内容'));
  } finally {
    storage.close();
    testCtx.cleanup();
  }
});

/**
 * find_files 的逐条复核必须与 gate 放行判据同构。
 *
 * 缺陷形态：gate 已按队内同域豁免放行、ripgrep 也真搜到了，但工具层的逐条过滤只看
 * `isCrossWorkspace` 一个事实字段就全剔 → **审批 0 次但 `files=[]`** 的假绿。
 * 所以断言必须成对：零审批 **且** 命中非空；只验前者会放过「根本没返回」。
 *
 * 走 `executeTool` 真入口（不是直调 gate）——gate 级用例验「闸放行」，这条验「结果真返回」。
 */
test('find_files 队内副本：零审批且命中真返回；队外审批后回传；受保护仍剔（#266）', async () => {
  const testCtx = createIsolatedTestContext('jsll-peer-find-');
  const peerRoot = path.join(testCtx.rootDir, 'team-ws', 'bob');
  const outsideRoot = path.join(testCtx.rootDir, 'outside');
  fs.mkdirSync(peerRoot, { recursive: true });
  fs.mkdirSync(outsideRoot, { recursive: true });
  fs.writeFileSync(path.join(peerRoot, 'feature.ts'), 'export const f = 1;\n', 'utf8');
  fs.writeFileSync(path.join(peerRoot, 'helper.ts'), 'export const h = 2;\n', 'utf8');
  fs.writeFileSync(path.join(outsideRoot, 'secret.ts'), 'outside\n', 'utf8');
  // 队内副本里的受保护内容：豁免不得越过受保护判定
  fs.mkdirSync(path.join(peerRoot, '.git'), { recursive: true });
  fs.writeFileSync(path.join(peerRoot, '.git', 'config.ts'), '[core]\n', 'utf8');

  const storage = new SqliteStorage({
    dataDir: testCtx.dataDir,
    workspaceRoots: [testCtx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const approvals: unknown[] = [];
  const service = new SessionService({
    storage,
    clock,
    processId: 'proc_peer_find',
    approvalPort: {
      async requestApproval(request) {
        approvals.push(request);
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'approved' as const,
          decidedByProcessId: 'proc_peer_find',
          reason: 'test-approve',
          decidedAt: clock.nowIso(),
        };
      },
    },
  });
  const session = service.createSession({
    title: '复核员',
    workspaceRoot: testCtx.workspaceDir,
    permissionMode: 'ask',
  });
  const turn = storage.createTurn({
    id: 'turn_peer_find',
    sessionId: session.id,
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
  });
  const policy = { storageDir: testCtx.dataDir, dbPath: storage.getStorageMeta().dbPath };
  const executor = createToolExecutor({
    service,
    policy,
    clock,
    // 队内根：协调工作区 + 队友副本（按域不按角色）
    teamWriteGuard: undefined,
    gate: new ExecutionGate({
      service,
      policy,
      clock,
      teamPeerRoots: () => [testCtx.workspaceDir, peerRoot],
    }),
  });
  const run = (args: unknown, callId: string) =>
    executor.executeTool('find_files', args, {
      sessionId: session.id,
      turnId: turn.id,
      callId,
    });

  try {
    // ① 队内队友副本：零审批 **且** 命中非空（成对，缺一即假绿）
    const peer = (await run({ pattern: '**/*.ts', path: peerRoot }, 'call_find_peer')) as Record<
      string,
      unknown
    >;
    assert.equal(peer.ok, true, `find_files 应成功，实际 ${JSON.stringify(peer)}`);
    const peerPaths = (peer.files as Array<{ path: string }>).map((f) => f.path);
    assert.ok(
      peerPaths.length >= 2,
      `队友副本里的命中必须真返回（≥2），实际 ${JSON.stringify(peerPaths)}——空数组就是「审批0次但没结果」的假绿`,
    );
    assert.ok(peerPaths.some((p) => p.includes('feature.ts')));
    assert.ok(peerPaths.some((p) => p.includes('helper.ts')));
    assert.equal(approvals.length, 0, '队内检索不该弹审批');
    // 受保护内容不得混进结果（豁免不越过受保护判定）
    assert.equal(
      peerPaths.some((p) => p.includes('.git')),
      false,
      '队内副本里的 .git 内容必须仍被剔除',
    );

    // 队外目录经过人工批准后可回传当前检索根内的普通文件。
    const outside = (await run({ pattern: '**/*.ts', path: outsideRoot }, 'call_find_out')) as Record<
      string,
      unknown
    >;
    const outPaths = ((outside.files as Array<{ path: string }> | undefined) ?? []).map((f) => f.path);
    assert.equal(
      outPaths.some((p) => p.includes('secret.ts')),
      true,
      '批准后须返回普通目标',
    );
    assert.equal(approvals.length, 1);
    assert.equal((approvals[0] as { callId?: string } | undefined)?.callId, 'call_find_out');
  } finally {
    storage.close();
    testCtx.cleanup();
  }
});

/**
 * fs-walk 回退路的同款断言（verifier P2④）。
 *
 * 为什么必须单独验：上面那条走的是 ripgrep 路（本机 rg 在），**回退路一行都没被执行**。
 * 3081070 修了 fs-walk 的匹配基准，但若没有这条用例，那次修复等于无人验证——
 * 只在「rg 恰好不可用」的机器上才会发作，正是最难被发现的一类。
 *
 * 强制回退：rgPath 指向不存在的二进制。
 * 同时钉住 P2③ 的锚定语义：`src/*.ts` 不得命中深层同名文件（与 rg -g 一致）。
 */
test('find_files fs-walk 回退路：队内命中真返回、受保护剔除、目录限定 pattern 不越层（P2③④）', async () => {
  const testCtx = createIsolatedTestContext('jsll-peer-find-fs-');
  const peerRoot = path.join(testCtx.rootDir, 'team-ws', 'bob');
  fs.mkdirSync(path.join(peerRoot, 'src'), { recursive: true });
  fs.mkdirSync(path.join(peerRoot, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(peerRoot, 'src', 'top.ts'), 'export const t = 1;\n', 'utf8');
  // 深层同名文件：`src/*.ts` 不该命中它（rg -g 的 / 锚定语义）
  fs.writeFileSync(path.join(peerRoot, 'src', 'deep', 'top.ts'), 'export const d = 1;\n', 'utf8');
  fs.writeFileSync(path.join(peerRoot, 'root-level.ts'), 'export const r = 1;\n', 'utf8');
  fs.mkdirSync(path.join(peerRoot, '.git'), { recursive: true });
  fs.writeFileSync(path.join(peerRoot, '.git', 'cfg.ts'), '[core]\n', 'utf8');

  const storage = new SqliteStorage({
    dataDir: testCtx.dataDir,
    workspaceRoots: [testCtx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const approvals: unknown[] = [];
  const service = new SessionService({
    storage,
    clock,
    processId: 'proc_peer_fs',
    approvalPort: {
      async requestApproval(request) {
        approvals.push(request);
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'approved' as const,
          decidedByProcessId: 'proc_peer_fs',
          reason: 'test-approve',
          decidedAt: clock.nowIso(),
        };
      },
    },
  });
  const session = service.createSession({
    title: '复核员',
    workspaceRoot: testCtx.workspaceDir,
    permissionMode: 'ask',
  });
  const turn = storage.createTurn({
    id: 'turn_peer_fs',
    sessionId: session.id,
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
  });
  const policy = { storageDir: testCtx.dataDir, dbPath: storage.getStorageMeta().dbPath };
  const executor = createToolExecutor({
    service,
    policy,
    clock,
    // 不存在的 rg 二进制 → runRipgrepFiles 返回 null → 强制走 fs-walk
    rgPath: path.join(testCtx.rootDir, 'definitely-not-ripgrep.exe'),
    gate: new ExecutionGate({
      service,
      policy,
      clock,
      teamPeerRoots: () => [testCtx.workspaceDir, peerRoot],
    }),
  });
  const run = (args: unknown, callId: string) =>
    executor.executeTool('find_files', args, {
      sessionId: session.id,
      turnId: turn.id,
      callId,
    });

  try {
    // ① 无目录限定 pattern：队内命中真返回（回退路也必须过队内豁免）
    const all = (await run({ pattern: '*.ts', path: peerRoot }, 'call_fs_all')) as Record<string, unknown>;
    assert.equal(all.ok, true, `fs-walk 应成功，实际 ${JSON.stringify(all)}`);
    assert.equal(all.engine, 'fs-walk', '前提：必须真的走了回退路，否则这条用例验的还是 rg');
    const allPaths = (all.files as Array<{ path: string }>).map((f) => f.path);
    assert.ok(
      allPaths.some((p) => p.includes('root-level.ts')),
      `回退路对队友副本必须真返回命中，实际 ${JSON.stringify(allPaths)}`,
    );
    assert.equal(approvals.length, 0, '队内检索不该弹审批');
    assert.equal(allPaths.some((p) => p.includes('.git')), false, '受保护内容必须剔除');

    // ② 锚定语义（P2③）：`src/*.ts` 只命中 src 直属，不越层到 src/deep。
    //
    // ⚠️ 断言按**数量**判，不按路径后缀判：队外文件展示被 `toModelDisplayPath`
    // 收敛成 `[external]/<basename>`（丢目录），src/top.ts 与 src/deep/top.ts 展示同名。
    // 这是既有展示口径的可用性缺口（已另行登记），不是本条要修的东西。
    const anchored = (await run({ pattern: 'src/*.ts', path: peerRoot }, 'call_fs_anchor')) as Record<
      string,
      unknown
    >;
    assert.equal(anchored.engine, 'fs-walk');
    const anchorPaths = (anchored.files as Array<{ path: string }>).map((f) => f.path);
    assert.equal(
      anchorPaths.length,
      1,
      `src/*.ts 只该命中 src/top.ts 一条（不含 src/deep/top.ts），实际 ${JSON.stringify(anchorPaths)}`,
    );

    // ③ **真正能暴露 basename 兜底漂移的 pattern**：`deep/*.ts`。
    //
    // 为什么上一条验不到：`src/*.ts` 的 matcher 是 `^src/[^/]*\.ts$`，而 basename 是
    // `top.ts`——它本来就不匹配带目录前缀的 matcher，兜底对它无效，所以关掉兜底也绿。
    // 要暴露漂移必须让 **basename 恰好匹配整个 pattern**：`deep/*.ts` 不行（同理），
    // 但 `*.ts` 在**限定子目录**下搜索时，兜底会让「相对搜索根不匹配」的文件也进来。
    // 这里用 `top.ts` 精确名 + 搜索根=peerRoot：
    //   - 正确实现：rel 是 `src/top.ts`/`src/deep/top.ts`/`root-level.ts`，matcher `^top\.ts$`
    //     全不匹配 rel；pattern 无目录 → 允许 basename 匹配 → 命中两条 top.ts（符合 rg -g 语义）
    //   - 若把「无目录限定才允许 basename」错写成「一律不允许」→ 命中 0 条
    // 所以这条钉的是「无目录 pattern 必须能按文件名匹配」，与 ② 的「有目录必须锚定」成对。
    const byName = (await run({ pattern: 'top.ts', path: peerRoot }, 'call_fs_byname')) as Record<
      string,
      unknown
    >;
    assert.equal(byName.engine, 'fs-walk');
    const byNamePaths = (byName.files as Array<{ path: string }>).map((f) => f.path);
    assert.equal(
      byNamePaths.length,
      2,
      `无目录 pattern 'top.ts' 应按文件名命中两层共 2 条（rg -g 语义），实际 ${JSON.stringify(byNamePaths)}`,
    );
  } finally {
    storage.close();
    testCtx.cleanup();
  }
});

/**
 * run_command 的 Windows 引号吞噬回归验证。
 *
 * 缺陷：cmd `/s` 会剥掉它认为是「外层」的引号，`-m "a b c"` 退化成 `-m a b c`，
 * git 把 b/c 当 pathspec → `pathspec 'b' did not match`。中文提交信息必带空格，
 * 于是按 U4-B 指引（成员改完要 git commit）做的成员**必然失败**并烧光工具步上限。
 *
 * 必须真 spawn 真 git（不是 mock）：这个缺陷发生在 cmd 的参数解析层，
 * mock 掉 spawn 就什么都验不到。四种输入成对钉住，见 #328 验收口径。
 */
test('run_command Windows 引号：带空格/中文提交信息逐字保留，无空格不回归，cmd 内建与串联仍可用', async () => {
  const testCtx = createIsolatedTestContext('jsll-cmd-quote-');
  const repoDir = path.join(testCtx.rootDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const storage = new SqliteStorage({
    dataDir: testCtx.dataDir,
    workspaceRoots: [testCtx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const approvals: unknown[] = [];
  const service = new SessionService({
    storage,
    clock,
    processId: 'proc_cmd_quote',
    approvalPort: {
      async requestApproval(request) {
        approvals.push(request);
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'approved' as const,
          decidedByProcessId: 'proc_cmd_quote',
          reason: 'test-approve',
          decidedAt: clock.nowIso(),
        };
      },
    },
  });
  // full 档：本例验的是参数传递，不是审批链（审批另有专门用例）
  const session = service.createSession({
    title: '命令引号',
    workspaceRoot: repoDir,
    permissionMode: 'full',
  });
  const turn = storage.createTurn({
    id: 'turn_cmd_quote',
    sessionId: session.id,
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
  });
  const policy = { storageDir: testCtx.dataDir, dbPath: storage.getStorageMeta().dbPath };
  const executor = createToolExecutor({ service, policy, clock });
  let callSeq = 0;
  const run = async (command: string, args: string[]) => {
    callSeq += 1;
    return (await executor.executeTool(
      'run_command',
      { command, args, cwd: repoDir },
      { sessionId: session.id, turnId: turn.id, callId: `call_cmd_${callSeq}` },
    )) as Record<string, unknown>;
  };

  try {
    // 造一个真 git 仓（身份用 -c 传，不动全局/主仓 config）
    const init = await run('git', ['init', '-q']);
    assert.equal(
      init.exitCode,
      0,
      `git init 应成功；stdout=${String(init.stdout ?? '')} stderr=${String(init.stderr ?? '')} code=${String(init.code ?? '')} msg=${String(init.message ?? '')}`,
    );
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'one\n', 'utf8');
    await run('git', ['add', 'a.txt']);

    const identity = ['-c', 'user.name=Quote Test', '-c', 'user.email=quote@test.local'];

    // ① 带空格英文提交信息：exit 0 且 git log 逐字等于传入值
    const msgEn = 'alpha.txt: change the only line';
    const commitEn = await run('git', [...identity, 'commit', '-q', '-m', msgEn]);
    assert.equal(
      commitEn.exitCode,
      0,
      `带空格英文信息应提交成功，实际 ${JSON.stringify(commitEn)}`,
    );
    const logEn = await run('git', ['log', '-1', '--pretty=%s']);
    assert.equal(String(logEn.stdout).trim(), msgEn, '提交信息必须逐字保留，不能被拆成 pathspec');

    // ② 中文带空格：同样逐字保留（这是产品默认路径，U4-B 指引成员写清做了什么）
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'two\n', 'utf8');
    await run('git', ['add', 'a.txt']);
    const msgZh = '中文 提交 信息：把唯一一行改成 two';
    const commitZh = await run('git', [...identity, 'commit', '-q', '-m', msgZh]);
    assert.equal(
      commitZh.exitCode,
      0,
      `中文带空格信息应提交成功，实际 ${JSON.stringify(commitZh)}`,
    );
    const logZh = await run('git', ['log', '-1', '--pretty=%s']);
    assert.equal(String(logZh.stdout).trim(), msgZh, '中文提交信息必须逐字保留');

    // ③ 无空格参数不回归（原缺陷只在带空格时发作，这条防止修过头）
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'three\n', 'utf8');
    await run('git', ['add', 'a.txt']);
    const commitSingle = await run('git', [...identity, 'commit', '-q', '-m', 'single-token']);
    assert.equal(commitSingle.exitCode, 0);
    const logSingle = await run('git', ['log', '-1', '--pretty=%s']);
    assert.equal(String(logSingle.stdout).trim(), 'single-token');

    // ④ cmd 内建命令与 && 串联仍可用（修法 B 保留 shell 能力的理由）
    if (process.platform === 'win32') {
      const echo = await run('echo', ['hello-quote']);
      assert.equal(echo.exitCode, 0);
      assert.ok(String(echo.stdout).includes('hello-quote'), 'cmd 内建 echo 必须仍可用');

      const chained = await run('cmd', ['/c', 'echo first && echo second']);
      assert.equal(chained.exitCode, 0);
      const chainedOut = String(chained.stdout);
      assert.ok(chainedOut.includes('first') && chainedOut.includes('second'), '&& 串联必须仍可用');
    }
  } finally {
    storage.close();
    testCtx.cleanup();
  }
});

// ---------------------------------------------------------------- provider 链路（sessionId 穿透）

/**
 * provider 每轮的工具清单必须按 sessionId 取。
 *
 * 这条链路是「剥 schema」防线的唯一起点：宿主共享一个执行器实例，sessionId 一旦在
 * resolveToolDefinitionsForTurn → resolveToolDefinitions → getSchemas 中途丢失，
 * 成员就永远拿不到团队工具、只读角色也剥不掉写工具，而且**不会报错**——只会静默降级。
 * 所以这里直接断言「真的传到了」，而不只是断言最终清单长什么样。
 */
test('provider 穿透：streamTurn 把 request.sessionId 传给 getSchemas，团队成员才拿到团队工具', async () => {
  const testCtx = createIsolatedTestContext('jsll-team-provider-');
  const storage = new SqliteStorage({
    dataDir: testCtx.dataDir,
    workspaceRoots: [testCtx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const credentials = new InMemoryCredentialPort();
  await credentials.setKey('p', 'sk-team-provider-test');
  storage.saveProviderConfig({
    id: 'p',
    name: 'P',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    defaultModelId: 'm1',
    models: ['m1'],
  });

  const service = new SessionService({ storage, clock, processId: 'proc_provider' });
  const coordinator = service.createSession({
    title: '协调会话',
    workspaceRoot: testCtx.workspaceDir,
    permissionMode: 'ask',
  });
  const memberSession = storage.createSession({
    title: '执行员会话',
    workspaceRoot: testCtx.workspaceDir,
    permissionMode: 'ask',
    kind: 'member',
    parentSessionId: coordinator.id,
  });

  const stub = makeTeamStub({ role: 'executor', enableSubagent: false });
  stub.nonMemberSessionIds.add(coordinator.id);
  const policy = { storageDir: testCtx.dataDir, dbPath: storage.getStorageMeta().dbPath };
  const executor = createToolExecutor({ service, policy, clock, team: stub.ports });

  /** 每次 getSchemas 的实参都记下来：这是本用例的核心断言对象。 */
  const seenSchemaSessionIds: Array<string | null | undefined> = [];
  const capturedBodies: Array<Record<string, unknown>> = [];
  const provider = createGenericMultiProtocolProvider({
    storage,
    credentials,
    authorizeNetwork: createTestNetworkAuthorizer('approve'),
    tools: {
      executeTool: (name, args, context) => executor.executeTool(name, args, context),
      getSchemas: (schemaOptions) => {
        seenSchemaSessionIds.push(schemaOptions?.sessionId);
        return executor.getSchemas(schemaOptions);
      },
    },
    fetch: async (_input, init) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n',
              ),
            );
            controller.close();
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
      );
    },
  });

  try {
    for await (const _chunk of provider.streamTurn(
      {
        sessionId: memberSession.id,
        turnId: 'turn_p',
        callId: 'call_p',
        providerId: 'p',
        modelId: 'm1',
        messages: [{ role: 'user', content: 'x' }],
        workspaceRoot: testCtx.workspaceDir,
      },
      new AbortController().signal,
    )) {
      // 消费完整流
    }

    // 1. sessionId 真的透传到了 getSchemas：构造期有一次不带身份的兜底快照（正常），
    //    但每次都必须是 undefined 或本会话 id，绝不能是别的会话 id。
    assert.ok(seenSchemaSessionIds.length > 0, 'getSchemas 应至少被调用一次');
    for (const id of seenSchemaSessionIds) {
      assert.ok(
        id === undefined || id === null || id === memberSession.id,
        `getSchemas 收到了错误的 sessionId：${String(id)}`,
      );
    }
    assert.ok(
      seenSchemaSessionIds.includes(memberSession.id),
      '每轮工具清单必须带本会话 id——不带就永远拿不到团队工具（静默降级）',
    );

    // 2. 落进请求体的工具清单确实包含团队工具（这张清单才是模型看到的）
    const body = capturedBodies.at(-1)!;
    const toolNames = (body.tools as Array<{ function?: { name?: string } }> | undefined)
      ?.map((item) => item.function?.name ?? '')
      .filter((name) => name.length > 0);
    assert.ok(toolNames && toolNames.length > 0, '请求体应带工具清单');
    assert.ok(toolNames!.includes('post_message'), '执行员应拿到 post_message');
    assert.ok(toolNames!.includes('read_board'), '执行员应拿到 read_board');
    // 执行员未开自拉帮手：不给 team；也不给成员直接的提问通道
    assert.equal(toolNames!.includes('team'), false);
    assert.equal(toolNames!.includes('ask_user_question'), false);
  } finally {
    storage.close();
    testCtx.cleanup();
  }
});

// ---------------------------------------------------------------- P0 对话直接建队 & 同轮拉人 + P2 schema & [peer:] 回读闭环

test('P0 对话直接建队 & 同轮拉人：主会话仅暴露 team，create/add 建队后立即拿齐 6 个团队工具', async () => {
  const testCtx = createIsolatedTestContext('jsll-team-create-tool-');
  const storage = new SqliteStorage({
    dataDir: testCtx.dataDir,
    workspaceRoots: [testCtx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const service = new SessionService({ storage, clock, processId: 'proc_team_create' });
  const teamService = new TeamService({ storage, clock });
  let disabledTools: string[] = [];
  const policy = { storageDir: testCtx.dataDir, dbPath: storage.getStorageMeta().dbPath };
  const executor = createToolExecutor({
    service,
    policy,
    clock,
    team: teamService,
    teamWriteGuard: (sid) => teamService.describeWriteDenial(sid),
    omitTools: () => disabledTools,
  });

  try {
    // 1. 普通主会话未建队：仅暴露 team，不把另外 5 个团队工具塞给普通会话
    const mainA = service.createSession({ title: '主会话A', workspaceRoot: testCtx.workspaceDir });
    const sideA = storage.createSession({
      title: '侧边会话A',
      workspaceRoot: testCtx.workspaceDir,
      kind: 'side',
      parentSessionId: mainA.id,
    });
    const schemasMainBefore = executor
      .getSchemas({ sessionId: mainA.id, includeUnsupported: true })
      .map((s) => s.name as string);
    assert.equal(schemasMainBefore.includes('team'), true, '未建队主会话应暴露 team 入口');
    for (const other of ['post_message', 'read_board', 'team_wait', 'send_message', 'schedule']) {
      assert.equal(schemasMainBefore.includes(other), false, `未建队主会话不应暴露 ${other}`);
    }

    // 侧边会话与设置禁用时都不暴露 team
    const schemasSide = executor
      .getSchemas({ sessionId: sideA.id, includeUnsupported: true })
      .map((s) => s.name as string);
    assert.equal(schemasSide.includes('team'), false, '侧边会话不得暴露 team');
    disabledTools = ['team'];
    const schemasDisabled = executor
      .getSchemas({ sessionId: mainA.id, includeUnsupported: true })
      .map((s) => s.name as string);
    assert.equal(schemasDisabled.includes('team'), false, '设置禁用 team 时不得暴露');
    disabledTools = [];

    // 2. 未建队调非 create/add 的 team 动作返回清晰提示；硬调其他 5 个团队工具仍硬拒；side 调 create 被拒
    const turnA = storage.createTurn({
      id: 'turn_create_a',
      sessionId: mainA.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const statusBefore = (await executor.executeTool(
      'team',
      { action: 'status' },
      { sessionId: mainA.id, turnId: turnA.id, callId: 'call_status_before' },
    )) as Record<string, unknown>;
    assert.equal(statusBefore.ok, false);
    assert.ok(String(statusBefore.message).includes('create') || String(statusBefore.message).includes('组建团队'));

    const readBefore = (await executor.executeTool(
      'read_board',
      {},
      { sessionId: mainA.id, turnId: turnA.id, callId: 'call_read_before' },
    )) as Record<string, unknown>;
    assert.equal(readBefore.ok, false);
    assert.equal(readBefore.code, 'UNSUPPORTED');
    assert.ok(String(readBefore.message).includes('不在任何团队'));

    const sideCreate = (await executor.executeTool(
      'team',
      { action: 'create', title: '越权建队' },
      { sessionId: sideA.id, turnId: turnA.id, callId: 'call_side_create' },
    )) as Record<string, unknown>;
    assert.equal(sideCreate.ok, false);
    assert.equal(teamService.getTeamByCoordinatorSession(sideA.id), null);

    // 3. 参数不合法的 team(action:'add') 不应留下空团队；合法的直接 add 自动先建队再拉员
    const badAdd = (await executor.executeTool(
      'team',
      { action: 'add', name: 'only-name' },
      { sessionId: mainA.id, turnId: turnA.id, callId: 'call_bad_add' },
    )) as Record<string, unknown>;
    assert.equal(badAdd.ok, false);
    assert.equal(teamService.getTeamByCoordinatorSession(mainA.id), null, '参数非法的 add 不应留下空队');

    const directAdd = (await executor.executeTool(
      'team',
      { action: 'add', name: 'worker-1', brief: '@worker-1 立刻开工' },
      { sessionId: mainA.id, turnId: turnA.id, callId: 'call_direct_add' },
    )) as Record<string, unknown>;
    assert.equal(directAdd.ok, true, `直接 add 应成功，实际 ${JSON.stringify(directAdd)}`);
    assert.equal(directAdd.teamCreated, true);
    assert.equal(directAdd.teamTitle, '团队', '未传 title 时队名应缺省为「团队」');
    const createdTeam = teamService.getTeamByCoordinatorSession(mainA.id);
    assert.ok(createdTeam, '应已建成团队');
    const membersA = teamService.getStatus(createdTeam.id).members;
    assert.ok(membersA.some((m) => m.name === 'worker-1'));

    // 建队后主会话立即拿齐全部 6 个团队工具（同轮下一步/下一轮）
    const schemasMainAfter = executor
      .getSchemas({ sessionId: mainA.id, includeUnsupported: true })
      .map((s) => s.name as string);
    for (const toolName of TEAM_TOOL_NAMES) {
      assert.equal(schemasMainAfter.includes(toolName), true, `建队后协调会话应拿到 ${toolName}`);
    }

    // 4. 另一主会话用 team(action:'create', template_id) 显式建队并装配模板成员
    const tpl = storage.saveTeamTemplate({
      name: '审查双人模板',
      defaultReadonly: false,
      members: [
        {
          name: 'coder',
          role: 'executor',
          modelId: null,
          enableWrite: true,
          enableMcp: false,
          enableSubagent: false,
          workspaceMode: 'inherit',
          brief: null,
        },
        {
          name: 'checker',
          role: 'verifier',
          modelId: null,
          enableWrite: false,
          enableMcp: false,
          enableSubagent: false,
          workspaceMode: 'inherit',
          brief: '@checker 核对代码',
        },
      ],
    });
    const mainB = service.createSession({ title: '主会话B', workspaceRoot: testCtx.workspaceDir });
    const turnB = storage.createTurn({
      id: 'turn_create_b',
      sessionId: mainB.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const createRes = (await executor.executeTool(
      'team',
      { action: 'create', title: '模板突击队', template_id: tpl.id },
      { sessionId: mainB.id, turnId: turnB.id, callId: 'call_create_tpl' },
    )) as Record<string, unknown>;
    assert.equal(createRes.ok, true, `template 建队应成功，实际 ${JSON.stringify(createRes)}`);
    assert.equal(createRes.created, true);
    const teamB = teamService.getTeamByCoordinatorSession(mainB.id)!;
    assert.equal(teamB.title, '模板突击队');
    const rosterB = teamService.getStatus(teamB.id).members.map((m) => m.name);
    assert.ok(rosterB.includes('coder'));
    assert.ok(rosterB.includes('checker'));

    // 已在团队里再次 create 应报错提示不重复建队
    const dupCreate = (await executor.executeTool(
      'team',
      { action: 'create', title: '二队' },
      { sessionId: mainB.id, turnId: turnB.id, callId: 'call_dup_create' },
    )) as Record<string, unknown>;
    assert.equal(dupCreate.ok, false);
    assert.ok(String(dupCreate.message).includes('已在团队'));
  } finally {
    storage.close();
    testCtx.cleanup();
  }
});

test('P2 工具 schema 不泄漏 ExecutionGate 且 team action 包含 create', () => {
  const schemas = getToolSchemas({
    includeUnsupported: true,
    browserAvailable: true,
    teamTools: TEAM_TOOL_NAMES,
  });
  for (const schema of schemas) {
    const serialized = JSON.stringify({
      description: schema.description,
      parameters: schema.parameters,
    });
    assert.equal(
      serialized.includes('ExecutionGate'),
      false,
      `工具 ${schema.name} 的 schema 不得泄漏内部类名 ExecutionGate`,
    );
  }
  const teamSchema = schemas.find((s) => s.name === 'team')!;
  const actionEnum = (
    (teamSchema.parameters.properties as Record<string, { enum?: string[] }>).action?.enum ?? []
  );
  assert.ok(actionEnum.includes('create'), 'team 工具 action enum 必须包含 create');
});

test('P2 [peer:<memberName>]/... 队友路径展示、回读闭环与越权拦截', async () => {
  const testCtx = createIsolatedTestContext('jsll-peer-display-');
  const bobRoot = path.join(testCtx.rootDir, 'team-ws', 'bob');
  const outsideRoot = path.join(testCtx.rootDir, 'outside');
  fs.mkdirSync(path.join(bobRoot, 'src', 'deep'), { recursive: true });
  fs.mkdirSync(outsideRoot, { recursive: true });
  fs.writeFileSync(path.join(bobRoot, 'src', 'deep', 'top.ts'), 'export const deepToken = "ok-deep";\n', 'utf8');
  fs.writeFileSync(path.join(bobRoot, 'src', 'root.ts'), 'export const rootToken = 1;\n', 'utf8');
  fs.writeFileSync(path.join(bobRoot, '.env'), 'SECRET_KEY=super_secret_123\n', 'utf8');
  fs.writeFileSync(path.join(outsideRoot, 'secret.txt'), 'outside-secret\n', 'utf8');

  const storage = new SqliteStorage({
    dataDir: testCtx.dataDir,
    workspaceRoots: [testCtx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const approvals: unknown[] = [];
  const service = new SessionService({
    storage,
    clock,
    processId: 'proc_peer_disp',
    approvalPort: {
      async requestApproval(request) {
        approvals.push(request);
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'approved' as const,
          decidedByProcessId: 'proc_peer_disp',
          reason: 'test-approve',
          decidedAt: clock.nowIso(),
        };
      },
    },
  });
  const teamService = new TeamService({
    storage,
    clock,
    provisionWorkspace: async (input) => ({
      mode: input.requestedMode,
      requestedMode: input.requestedMode,
      workspacePath: bobRoot,
      degraded: false,
      notice: null,
      branch: null,
    }),
  });
  const policy = {
    storageDir: testCtx.dataDir,
    dbPath: storage.getStorageMeta().dbPath,
    extraRoots: [outsideRoot],
  };
  // 模拟真实宿主接线：gate 只注 teamPeerRoots，executor 注 team: teamService
  const gate = new ExecutionGate({
    service,
    policy,
    clock,
    teamPeerRoots: (sid) => teamService.peerWorkspaceRoots(sid),
  });
  const executor = createToolExecutor({
    service,
    policy,
    clock,
    gate,
    team: teamService,
  });

  try {
    const coordinator = service.createSession({
      title: '协调员',
      workspaceRoot: testCtx.workspaceDir,
      permissionMode: 'ask',
    });
    const team = teamService.createTeam({ coordinatorSessionId: coordinator.id, title: '互读展示队' });
    const bob = await teamService.addMember({
      teamId: team.id,
      name: 'bob',
      brief: '@bob 写代码',
      workspaceMode: 'share',
    });
    const turn = storage.createTurn({
      id: 'turn_peer_disp',
      sessionId: coordinator.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const call = (name: string, args: unknown, callId: string) =>
      executor.executeTool(name, args, { sessionId: coordinator.id, turnId: turn.id, callId });

    // 1. find_files / list_dir / search_code 命中队友副本时展示为 [peer:bob]/<relPath>
    const found = (await call('find_files', { pattern: '**/*.ts', path: bobRoot }, 'c1')) as Record<string, unknown>;
    assert.equal(found.ok, true);
    const foundPaths = (found.files as Array<{ path: string }>).map((f) => f.path);
    assert.ok(
      foundPaths.includes('[peer:bob]/src/deep/top.ts'),
      `find_files 应返回带成员名与目录信息的路径，实际 ${JSON.stringify(foundPaths)}`,
    );

    const listed = (await call('list_dir', { path: '[peer:bob]' }, 'c2')) as Record<string, unknown>;
    assert.equal(listed.ok, true);
    assert.equal(listed.path, '[peer:bob]');

    const searched = (await call(
      'search_code',
      { query: 'deepToken', path: '[peer:bob]/src' },
      'c3',
    )) as Record<string, unknown>;
    assert.equal(searched.ok, true);
    const searchMatches = searched.matches as Array<{ path: string }>;
    assert.ok(searchMatches.some((m) => m.path === '[peer:bob]/src/deep/top.ts'));

    // 2. 用返回的 [peer:bob]/src/deep/top.ts 直接 read_file 回读成功，且零审批
    const readPeer = (await call('read_file', { path: '[peer:bob]/src/deep/top.ts' }, 'c4')) as Record<
      string,
      unknown
    >;
    assert.equal(readPeer.ok, true, `read_file 回读 [peer:bob]/... 应成功，实际 ${JSON.stringify(readPeer)}`);
    assert.equal(readPeer.path, '[peer:bob]/src/deep/top.ts');
    assert.ok(String(readPeer.content).includes('ok-deep'));
    assert.equal(approvals.length, 0, '队内队友工作区互读与检索全程零审批');

    // 3. 安全校验：受保护 .env 仍须人工确认；.. 逃逸与不存在成员一律拒绝
    const readEnv = (await call('read_file', { path: '[peer:bob]/.env' }, 'c5')) as Record<string, unknown>;
    assert.equal(readEnv.ok, true);
    assert.equal(approvals.length, 1, '队友副本里的 .env 仍须人工审批，不能免审');

    const traversal = (await call(
      'read_file',
      { path: '[peer:bob]/../../outside/secret.txt' },
      'c6',
    )) as Record<string, unknown>;
    assert.equal(traversal.ok, false);
    assert.equal(traversal.code, 'VALIDATION_ERROR');

    const unknownPeer = (await call(
      'read_file',
      { path: '[peer:nobody]/src/deep/top.ts' },
      'c7',
    )) as Record<string, unknown>;
    assert.equal(unknownPeer.ok, false);
    assert.equal(unknownPeer.code, 'VALIDATION_ERROR');

    // 4. killed 成员的 [peer:bob]/... 立即拒绝解析
    teamService.killMember({ teamId: team.id, memberId: bob.id });
    const afterKill = (await call(
      'read_file',
      { path: '[peer:bob]/src/deep/top.ts' },
      'c8',
    )) as Record<string, unknown>;
    assert.equal(afterKill.ok, false);
    assert.equal(afterKill.code, 'VALIDATION_ERROR');

    // 5. 普通非团队会话读 extraRoots 白名单目录仍展示为 [external]/<basename>，保持兼容
    const outsider = service.createSession({
      title: '普通会话',
      workspaceRoot: testCtx.workspaceDir,
      permissionMode: 'ask',
    });
    const outTurn = storage.createTurn({
      id: 'turn_out',
      sessionId: outsider.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const outRead = (await executor.executeTool(
      'read_file',
      { path: path.join(outsideRoot, 'secret.txt') },
      { sessionId: outsider.id, turnId: outTurn.id, callId: 'c_out' },
    )) as Record<string, unknown>;
    assert.equal(outRead.ok, true);
    assert.equal(outRead.path, '[external]/secret.txt');
  } finally {
    storage.close();
    testCtx.cleanup();
  }
});

