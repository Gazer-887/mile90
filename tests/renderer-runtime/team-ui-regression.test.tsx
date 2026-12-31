import collaborationSource from '../../src/renderer/src/hooks/useCollaborationController.tsx?raw';
import desktopCommandsSource from '../../src/renderer/src/hooks/useDesktopCommands.ts?raw';
import { getLocale, setActiveLocale, translate } from '../../src/shared/i18n';
import { SHORTCUTS as shortcutDefinitions } from '../../src/shared/shortcuts';
import { WORKBENCH_TAB_KINDS, workbenchTabTitle } from '../../src/shared/workbench-window';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
// 源码门禁用 Vite 的 ?raw 导入而不是 node:fs：这个目录属于 web 侧类型域
// （无 @types/node），用 fs 会把「跑不起来的门禁」留在仓库里。
import boardSource from '../../src/renderer/src/components/team/TeamBoardView.tsx?raw';
import actionsSource from '../../src/renderer/src/components/team/TeamCollaborationActions.tsx?raw';
import memberSessionSource from '../../src/renderer/src/components/team/TeamMemberSessionView.tsx?raw';
import cssSource from '../../src/renderer/src/components/team/team.css?raw';
import badgeSource from '../../src/renderer/src/components/team/team-badge.tsx?raw';
import approvalsSource from '../../src/renderer/src/components/team/team-approvals.ts?raw';
import drawerSource from '../../src/renderer/src/components/team/TeamApprovalDrawer.tsx?raw';
import storeSource from '../../src/renderer/src/components/team/team-store.ts?raw';
import viewModelSource from '../../src/renderer/src/components/team/team-view-model.ts?raw';
import motionSource from '../../src/renderer/src/components/team/team-motion.tsx?raw';
import railSource from '../../src/renderer/src/components/chat/ComposerTwinRail.tsx?raw';
import railTeamSource from '../../src/renderer/src/components/chat/ComposerTwinRailTeam.tsx?raw';
import capsuleSource from '../../src/renderer/src/components/chat/WorkspacePanel.tsx?raw';
import composerWorkBarSource from '../../src/renderer/src/components/chat/ComposerWorkBar.tsx?raw';
import capsuleSectionsSource from '../../src/renderer/src/components/chat/StatusCapsuleSections.tsx?raw';
import sidePanelSource from '../../src/renderer/src/components/chat/SideConversationPanel.tsx?raw';
import appSource from '../../src/renderer/src/App.tsx?raw';
import workbenchActionsSource from '../../src/renderer/src/hooks/useWorkbenchActions.ts?raw';
import workbenchWindowSource from '../../src/shared/workbench-window.ts?raw';
import tabMetaSource from '../../src/renderer/src/components/workbench/tab-meta.tsx?raw';
import tabContentSource from '../../src/renderer/src/components/workbench/WorkbenchTabContent.tsx?raw';
import type {
  BoardMessage,
  MemberUsage,
  Message,
  SubagentPromoteDraft,
  Team,
  TeamChannel,
  TeamMember,
  TeamView,
  UsageTotals,
  UserQuestionRequest,
} from '../../src/shared/contracts';
import { AUTOMATIC_TEAM_TITLE, TEAM_VIEW_MAX_BYTES } from '../../src/shared/contracts';
import { TeamBadge, TeamBadgeRow } from '../../src/renderer/src/components/team/team-badge';
import { approvalRiskRank, respondMemberApproval } from '../../src/renderer/src/components/team/team-approvals';
import { TeamReducedMotionProvider } from '../../src/renderer/src/components/team/team-motion';
import {
  TeamBoardView,
  buildCreateTeamInput,
} from '../../src/renderer/src/components/team/TeamBoardView';
import {
  TeamMemberSessionView,
  formatToolDetailContent,
  formatToolInputSummary,
  orderMemberSessionMessages,
} from '../../src/renderer/src/components/team/TeamMemberSessionView';
import {
  SubagentPromoteDraftCard,
  normalizePromoteDraft,
  validatePromoteDraft,
} from '../../src/renderer/src/components/chat/SubagentPromoteDraftCard';
import { QuestionCard } from '../../src/renderer/src/components/chat/QuestionCard';
import {
  __resetTeamStoreForTests,
  createTeam,
  EMPTY_TEAM_SNAPSHOT,
  listTeamTemplates,
  mergeMemberBranch,
  resumeTeamAll,
  setSystemMemberEnabled,
  stopTeamMember,
  type TeamSnapshot,
} from '../../src/renderer/src/components/team/team-store';
import { TeamCard, TeamEmptyCard } from '../../src/renderer/src/components/chat/WorkspacePanel';
import { NewSessionView } from '../../src/renderer/src/components/chat/NewSessionView';
import {
  STARTER_TAB_KINDS,
  TAB_KIND_META,
} from '../../src/renderer/src/components/workbench/tab-meta';
import chatHeaderSource from '../../src/renderer/src/components/chat/ChatHeader.tsx?raw';
import type { TeamTemplate } from '../../src/shared/contracts';
import {
  TEAM_ROLE_TONE,
  buildChannelTabs,
  buildMentionGraph,
  buildSandboxDocument,
  countUnread,
  deriveMemberDisplayState,
  detectMentionTargets,
  edgeStrokeWidth,
  fallbackNarratorSummary,
  filterMessages,
  findForbiddenWords,
  formatNarratorPhase,
  isTeamDisplayMode,
  layoutMentionGraph,
  measureViewHtml,
  memberDisplayName,
  mostUrgentState,
  normalizeBoardDraft,
  normalizeTeamDisplayMode,
  parseNarratorView,
  planCapsule,
  replayGraphAt,
  resolveBoardPhase,
  resolveTeamStopResumeState,
  teamCountsLabel,
  teamDisplayTitle,
  teamTotalTokens,
  TEAM_CAPSULE_WIDTH,
  TEAM_NARROW_CONTAINER_PX,
  TEAM_PERMISSION_MODE_BADGES,
  TEAM_UI_FORBIDDEN_WORDS,
  type TeamDisplayState,
} from '../../src/renderer/src/components/team/team-view-model';

/**
 * Team 看板与胶囊的渲染层回归（M4 切片 7）。
 *
 * 两类断言：
 * 1. **纯函数语义**——六态派生、胶囊截断优先级、状态机、关系图与沙箱外壳。
 *    这些是界面之外唯一可信的真相，钉住它们比截图更可靠。
 * 2. **源码门禁**——界面文案纪律（禁金额/禁 Swarm/禁内部术语）与「操作入口必须按键」，
 *    用真实的组件源码做断言，而不是靠人肉 review 记得住。
 */

// ---------------------------------------------------------------- 具名事实

const nowIso = '2026-11-21T06:00:00.000Z';

function makeTeam(overrides: Partial<Team> = {}): Team {
  return {
    id: 'team_1',
    coordinatorSessionId: 'sess_main',
    title: '前端攻坚组',
    teamReadonly: false,
    createdAt: nowIso,
    archivedAt: null,
    ...overrides,
  };
}

function makeMember(overrides: Partial<TeamMember> & { name: string }): TeamMember {
  return {
    id: `member_${overrides.name}`,
    teamId: 'team_1',
    role: 'executor',
    sessionId: `sess_${overrides.name}`,
    modelId: null,
    enableWrite: true,
    enableMcp: false,
    enableSubagent: false,
    workspaceMode: 'inherit',
    workspacePath: 'C:/workspace/mile90',
    spawnedByMemberId: null,
    state: 'waiting',
    createdAt: nowIso,
    ...overrides,
  };
}

function makeMessage(
  overrides: Partial<BoardMessage> & { seq: number; sender: string },
): BoardMessage {
  return {
    teamId: 'team_1',
    text: '一条留言',
    mentions: [],
    channel: 'main',
    kind: 'post',
    dmTo: null,
    createdAt: nowIso,
    ...overrides,
  };
}

// 内核里协调员的花名册名固定是 'coordinator'（@mention 寻址用），这里照实建，
// 顺带钉住「界面必须显示「协调员」而不是英文 id」。
const COORDINATOR = makeMember({
  name: 'coordinator',
  role: 'coordinator',
  state: 'working',
  sessionId: 'sess_main',
});
const YAN = makeMember({ name: '小研', state: 'working' });
const MA = makeMember({ name: '小码', state: 'waiting' });
const SHEN = makeMember({ name: '小审', role: 'verifier', state: 'working', enableWrite: false });
const NARRATOR = makeMember({ name: '叙述者', role: 'narrator', state: 'waiting' });

const MEMBERS = [COORDINATOR, YAN, MA, SHEN, NARRATOR];

function makeUsage(member: TeamMember, total: number): MemberUsage {
  return {
    memberId: member.id,
    memberName: member.name,
    role: member.role,
    sessionId: member.sessionId,
    callCount: 3,
    inputTokens: total,
    uncachedInputTokens: Math.round(total / 2),
    outputTokens: Math.round(total / 4),
    cacheReadTokens: Math.round(total / 2),
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: total,
  };
}

function makeTotals(total: number): UsageTotals {
  return {
    inputTokens: total,
    outputTokens: Math.round(total / 4),
    cacheReadTokens: Math.round(total / 2),
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: total,
  } as UsageTotals;
}

// ---------------------------------------------------------------- 六态派生

describe('六态派生：只认留言板上真发生过的事', () => {
  it('waiting + 明确未应答的用户提问 @ 协调员 → 等你拍板；正常 @coordinator 交付 → 已交付', () => {
    const waitingShen = makeMember({ name: '小审', role: 'verifier', state: 'waiting', enableWrite: false });
    const questionMessages = [
      makeMessage({ seq: 1, sender: 'coordinator', text: '@小审 开始复核', mentions: ['小审'] }),
      makeMessage({
        seq: 2,
        sender: '小审',
        text: '@coordinator 两个人改了同一段，需要你定合并顺序',
        mentions: ['coordinator'],
      }),
    ];
    expect(deriveMemberDisplayState(waitingShen, { messages: questionMessages })).toBe('needs-you');

    // 正常 @coordinator 交付工作帖（如 [done] 或已完成报告）且处于 waiting 时必须判定为 done
    const deliveryMessages = [
      makeMessage({ seq: 1, sender: 'coordinator', text: '@小审 开始复核', mentions: ['小审'] }),
      makeMessage({
        seq: 2,
        sender: '小审',
        text: '@coordinator [done] 复核已完成，无阻塞问题',
        mentions: ['coordinator'],
      }),
    ];
    expect(deriveMemberDisplayState(waitingShen, { messages: deliveryMessages })).toBe('done');

    const plainDeliveryMessages = [
      makeMessage({ seq: 1, sender: 'coordinator', text: '@小审 开始复核', mentions: ['小审'] }),
      makeMessage({
        seq: 2,
        sender: '小审',
        text: '@coordinator 复核报告已交付，请查收。',
        mentions: ['coordinator'],
      }),
    ];
    expect(deriveMemberDisplayState(waitingShen, { messages: plainDeliveryMessages })).toBe('done');
  });

  it('协调员之后回过话 → 不再挂「等你拍板」', () => {
    const waitingShen = makeMember({ name: '小审', role: 'verifier', state: 'waiting', enableWrite: false });
    const messages = [
      makeMessage({
        seq: 1,
        sender: '小审',
        text: '@coordinator 需要拍板',
        mentions: ['coordinator'],
      }),
      makeMessage({ seq: 2, sender: 'coordinator', text: '收到，我处理', mentions: ['小审'] }),
    ];
    expect(deriveMemberDisplayState(waitingShen, { messages })).not.toBe('needs-you');
  });

  it('working 优先级高于历史留言：只有存在真实待审批（pendingApprovalMemberIds）才判定 needs-you', () => {
    const messages = [
      makeMessage({
        seq: 1,
        sender: '小审',
        text: '@coordinator 需要你拍板：选方案 A 还是 B？',
        mentions: ['coordinator'],
      }),
    ];
    expect(deriveMemberDisplayState(SHEN, { messages })).toBe('working');
    expect(
      deriveMemberDisplayState(SHEN, {
        messages,
        pendingApprovalMemberIds: new Set([SHEN.id]),
      }),
    ).toBe('needs-you');
  });

  it('waiting + 自己 @ 的是队友而不是用户 → 等队友（时钟角标）', () => {
    const waitingYan = makeMember({ name: '小研', state: 'waiting' });
    const messages = [
      makeMessage({ seq: 1, sender: '小研', text: '@小审 麻烦看下这段', mentions: ['小审'] }),
    ];
    expect(deriveMemberDisplayState(waitingYan, { messages })).toBe('waiting-peer');
  });

  it('waiting + 私聊发给协调员也算等你拍板（dmTo 是收件真源）', () => {
    const waitingYan = makeMember({ name: '小研', state: 'waiting' });
    const messages = [
      makeMessage({
        seq: 5,
        sender: '小研',
        text: '有件事只跟你说',
        kind: 'dm',
        dmTo: 'coordinator',
      }),
    ];
    expect(deriveMemberDisplayState(waitingYan, { messages })).toBe('needs-you');
  });

  it('库里 waiting + 交过活（自己的留言晚于最近一次被叫） → 已交付', () => {
    const messages = [
      makeMessage({ seq: 1, sender: 'coordinator', text: '@小码 做数据层', mentions: ['小码'] }),
      makeMessage({ seq: 2, sender: '小码', text: '数据层做完了' }),
    ];
    expect(deriveMemberDisplayState(MA, { messages })).toBe('done');
  });

  it('库里 waiting + 没交过活 → 睡下（降透明）', () => {
    const messages = [
      makeMessage({ seq: 1, sender: 'coordinator', text: '@小码 做数据层', mentions: ['小码'] }),
    ];
    expect(deriveMemberDisplayState(MA, { messages })).toBe('parked');
  });

  it('stopped 绝不被历史 @coordinator/@peer 发帖覆盖；系统行写了「失败」 → 出错，否则 → 已停下', () => {
    const stoppedMember = makeMember({ name: '小码', state: 'stopped' });
    const failedMessages = [
      makeMessage({
        seq: 1,
        sender: '小码',
        text: '@coordinator 需要你拍板：选哪个方案？',
        mentions: ['coordinator'],
      }),
      makeMessage({
        seq: 3,
        sender: 'system',
        kind: 'system',
        text: '唤醒成员「小码」失败：额度不足（留言仍可复活它）',
      }),
    ];
    expect(deriveMemberDisplayState(stoppedMember, { messages: failedMessages })).toBe('failed');

    const stoppedWithHistoryMessages = [
      makeMessage({
        seq: 2,
        sender: '小码',
        text: '@coordinator 需要你拍板：之前的问题',
        mentions: ['coordinator'],
      }),
      makeMessage({ seq: 3, sender: 'system', kind: 'system', text: '成员「小码」已停下' }),
    ];
    expect(deriveMemberDisplayState(stoppedMember, { messages: stoppedWithHistoryMessages })).toBe(
      'stopped',
    );
  });

  it('killed 一律进归档（移出花名册），与留言内容无关', () => {
    const dead = makeMember({ name: '小码', state: 'killed' });
    expect(deriveMemberDisplayState(dead, { messages: [] })).toBe('archived');
  });

  it('协调员没有跑就只有「待命」，不会被误报成睡下或等你拍板', () => {
    const idleCoord = makeMember({ name: 'coordinator', role: 'coordinator', state: 'waiting' });
    expect(deriveMemberDisplayState(idleCoord, { messages: [] })).toBe('idle');
  });

  it('全队最紧急态取等你拍板；系统成员与已归档不参与', () => {
    const waitingShen = makeMember({ name: '小审', role: 'verifier', state: 'waiting', enableWrite: false });
    const messages = [
      makeMessage({ seq: 1, sender: '小审', text: '@coordinator 拍板', mentions: ['coordinator'] }),
    ];
    expect(mostUrgentState([COORDINATOR, YAN, MA, waitingShen, NARRATOR], messages)).toBe('needs-you');
    // 只有系统成员和归档成员时不该画状态点：它们不占编制，不代表用户在等什么。
    const onlySystem = [
      makeMember({ name: '叙述者', role: 'narrator', state: 'working' }),
      makeMember({ name: '小码', state: 'killed' }),
    ];
    expect(mostUrgentState(onlySystem, [])).toBeNull();
  });

  it('没有留言窗口时退化为耐久状态（不编造等你拍板）', () => {
    expect(mostUrgentState(MEMBERS)).toBe('working');
  });

  it('协调员在界面上显示为「协调员」，不是内核里的英文名', () => {
    expect(memberDisplayName(COORDINATOR)).toBe('协调员');
    expect(memberDisplayName(YAN)).toBe('小研');
  });
});

// ---------------------------------------------------------------- 胶囊截断

describe('胶囊：截断优先级 diff → 徽章 → 摘要', () => {
  it('宽容器：徽章串 + diff 都画，宽度上限 300', () => {
    const plan = planCapsule({
      members: MEMBERS,
      messages: [],
      containerWidth: 900,
      hasDiff: true,
    });
    expect(plan.narrow).toBe(false);
    expect(plan.maxWidth).toBe(TEAM_CAPSULE_WIDTH.wide);
    expect(plan.maxWidth).toBe(300);
    expect(plan.badges.length).toBe(3);
    // 4 名在册成员（协调员+3 执行/复核，不含叙述者）画了 3 个，溢出 1。
    expect(plan.overflow).toBe(1);
    expect(plan.showDiff).toBe(true);
  });

  it('窄容器：徽章串缩成计数徽（N·M）、diff 让位、宽度回退 240', () => {
    const plan = planCapsule({
      members: MEMBERS,
      messages: [],
      containerWidth: TEAM_NARROW_CONTAINER_PX - 1,
      hasDiff: true,
    });
    expect(plan.narrow).toBe(true);
    expect(plan.maxWidth).toBe(TEAM_CAPSULE_WIDTH.narrow);
    expect(plan.maxWidth).toBe(240);
    expect(plan.badges).toHaveLength(0);
    expect(plan.showDiff).toBe(false); // diff 是第一顺位被牺牲的
    // 4 名在册（协调员 + 小研 + 小码 + 小审，不含叙述者）· 3 人在 working
    // （协调员、小研、小审；小码 waiting）。这个数字是真实事实，不是估计。
    expect(plan.countChip).toBe('4·3');
  });

  it('徽章排序按紧迫度：等你拍板的排最前', () => {
    const waitingShen = makeMember({ name: '小审', role: 'verifier', state: 'waiting', enableWrite: false });
    const members = [COORDINATOR, YAN, MA, waitingShen, NARRATOR];
    const messages = [
      makeMessage({
        seq: 1,
        sender: '小审',
        text: '@coordinator 需要你拍板',
        mentions: ['coordinator'],
      }),
    ];
    const plan = planCapsule({ members, messages, containerWidth: 900, hasDiff: false });
    expect(plan.badges[0]?.name).toBe('小审');
    expect(plan.badges[0]?.state).toBe('needs-you');

    // 若成员正处于 working 但卡在待审批上，同样排最前并标为 needs-you
    const approvalPlan = planCapsule({
      members: MEMBERS,
      messages: [],
      containerWidth: 900,
      hasDiff: false,
      pendingApprovalMemberIds: new Set([SHEN.id]),
    });
    expect(approvalPlan.badges[0]?.name).toBe('小审');
    expect(approvalPlan.badges[0]?.state).toBe('needs-you');
  });

  it('已归档与系统成员都不占徽章位', () => {
    const members = [...MEMBERS, makeMember({ name: '已终止', state: 'killed' })];
    const plan = planCapsule({ members, messages: [], containerWidth: 900, hasDiff: false });
    expect(plan.badges.map((badge) => badge.name)).not.toContain('已终止');
    expect(plan.badges.map((badge) => badge.name)).not.toContain('叙述者');
    expect(plan.countChip.startsWith('4·')).toBe(true);
  });
});

// ---------------------------------------------------------------- 面板状态机

describe('看板状态机：能力缺失 > 出错 > 加载 > 空态 > 就绪', () => {
  it('宿主没团队能力 → unsupported（不伪装成「没有团队」）', () => {
    expect(
      resolveBoardPhase({ hostUnsupported: true, loading: false, error: 'boom', hasTeam: false }),
    ).toBe('unsupported');
  });

  it('出错优先于空态：点了组建失败却看到空态等于没反馈', () => {
    expect(
      resolveBoardPhase({
        hostUnsupported: false,
        loading: false,
        error: '建队失败',
        hasTeam: false,
      }),
    ).toBe('error');
  });

  it('加载中优先于空态（避免先闪一下「还没有团队」）', () => {
    expect(
      resolveBoardPhase({ hostUnsupported: false, loading: true, error: null, hasTeam: false }),
    ).toBe('loading');
  });

  it('无队且无错 → empty；有队 → ready', () => {
    expect(
      resolveBoardPhase({ hostUnsupported: false, loading: false, error: null, hasTeam: false }),
    ).toBe('empty');
    expect(
      resolveBoardPhase({ hostUnsupported: false, loading: false, error: null, hasTeam: true }),
    ).toBe('ready');
  });
});

// ---------------------------------------------------------------- 留言流

describe('留言流：频道 / 私聊 / 搜索 / 按人过滤', () => {
  const messages = [
    makeMessage({ seq: 1, sender: 'coordinator', text: '@小研 先做工具组', mentions: ['小研'] }),
    makeMessage({ seq: 2, sender: '小研', text: '工具组做完了', channel: 'main' }),
    makeMessage({ seq: 3, sender: '小研', text: '前端那段我看了', channel: '前端' }),
    makeMessage({ seq: 4, sender: '小研', text: '只给你', kind: 'dm', dmTo: 'coordinator' }),
    makeMessage({ seq: 5, sender: 'system', kind: 'system', text: '小码 已睡下' }),
  ];
  const channels: TeamChannel[] = [
    { teamId: 'team_1', name: 'main', members: [], createdBy: 'coordinator', createdAt: nowIso },
    { teamId: 'team_1', name: '前端', members: [], createdBy: 'coordinator', createdAt: nowIso },
  ];
  const tabs = buildChannelTabs(channels);

  it('频道条 = 全部 + 真实频道 + 私聊（不造假频道）', () => {
    expect(tabs.map((tab) => tab.label)).toEqual(['全部', '#main', '#前端', '私聊']);
  });

  it('#前端 只出该频道的留言，系统行与私聊不混进来', () => {
    const front = tabs.find((tab) => tab.label === '#前端')!;
    const result = filterMessages(messages, { tab: front, search: '', sender: null });
    expect(result.map((m) => m.seq)).toEqual([3]);
  });

  it('私聊标签只出 dm', () => {
    const dm = tabs.find((tab) => tab.label === '私聊')!;
    const result = filterMessages(messages, { tab: dm, search: '', sender: null });
    expect(result.map((m) => m.seq)).toEqual([4]);
  });

  it('按发帖人过滤 + 搜索可叠加（搜索匹配正文与作者）', () => {
    const all = tabs[0]!;
    const bySender = filterMessages(messages, { tab: all, search: '', sender: '小研' });
    expect(bySender.map((m) => m.seq)).toEqual([2, 3, 4]);
    const searched = filterMessages(messages, { tab: all, search: '前端', sender: null });
    expect(searched.map((m) => m.seq)).toEqual([3]);
  });

  it('未读只数别人的新留言，系统行不算（否则角标永远挂着一个数字）', () => {
    expect(countUnread(messages, 2)).toBe(2); // seq 3、4
    expect(countUnread(messages, 0)).toBe(3); // seq 2、3、4（seq 1 是自己发的）
  });

  it('团队卡计数含协调员、不含系统成员（人数与用量同口径）', () => {
    expect(teamCountsLabel(MEMBERS, [])).toBe('4 人 · 3 干活');
  });
});

// ---------------------------------------------------------------- 关系图

describe('关系图：静态 @mention 图 + 回放', () => {
  const messages = [
    makeMessage({
      seq: 1,
      sender: 'coordinator',
      text: '@小研 @小码 分工',
      mentions: ['小研', '小码'],
    }),
    makeMessage({ seq: 2, sender: '小研', text: '@小审 复核下', mentions: ['小审'] }),
    makeMessage({ seq: 3, sender: 'coordinator', text: '@all 全体注意', mentions: ['all'] }),
    makeMessage({ seq: 4, sender: '小审', text: '@coordinator 要拍板', mentions: ['coordinator'] }),
  ];

  it('@all 展开成虚线广播边，且不叠加到实边的次数上', () => {
    const graph = buildMentionGraph(MEMBERS, messages);
    const allEdges = graph.edges.filter((edge) => edge.kind === 'all');
    expect(allEdges.length).toBeGreaterThan(0);
    const real = graph.edges.find(
      (edge) => edge.kind === 'mention' && edge.from === 'coordinator' && edge.to === '小研',
    );
    // seq 1 的 @小研 记 1 次；seq 3 的 @all 不该把它加成 2。
    expect(real?.count).toBe(1);
  });

  it('批量成员：@名 也认「名-1」，关系不会漏人', () => {
    const batch = [...MEMBERS, makeMember({ name: '小研-1', state: 'working' })];
    const graph = buildMentionGraph(batch, [
      makeMessage({ seq: 1, sender: 'coordinator', text: '@小研 干活', mentions: ['小研'] }),
    ]);
    const targets = graph.edges
      .filter((edge) => edge.from === 'coordinator' && edge.kind === 'mention')
      .map((edge) => edge.to);
    expect(targets).toContain('小研-1');
  });

  it('回放裁到光标：未发生的边不出现，线宽按已播放比例缩', () => {
    const graph = buildMentionGraph(MEMBERS, messages);
    const early = replayGraphAt(graph, 1);
    expect(early.edges.every((edge) => edge.firstSeq <= 1)).toBe(true);
    const full = replayGraphAt(graph, graph.maxSeq);
    expect(full.edges.length).toBeGreaterThanOrEqual(early.edges.length);
  });

  it('布局稳定：协调员固定顶部居中，同一花名册两次结果相同（回放不跳位）', () => {
    const graph = buildMentionGraph(MEMBERS, messages);
    const a = layoutMentionGraph(graph.nodes, 380, 230);
    const b = layoutMentionGraph(graph.nodes, 380, 230);
    expect(a).toEqual(b);
    const coordPoint = a.find((point) => point.name === 'coordinator');
    expect(coordPoint?.x).toBe(190);
  });

  it('线宽是次数的单调函数且有上限（不让一次重叫画成一条粗黑线）', () => {
    expect(edgeStrokeWidth(1)).toBeLessThan(edgeStrokeWidth(5));
    expect(edgeStrokeWidth(1000)).toBeLessThanOrEqual(6);
  });
});

// ---------------------------------------------------------------- 叙述者摘要

describe('叙述者摘要：坏 JSON 不白屏，字段缺失退回兜底', () => {
  const fallback = { headline: '兜底摘要', phase: 'idle', asOfSeq: 7 };

  it('没有总览 → fromNarrator=false，用基础摘要（不编造进度）', () => {
    const parsed = parseNarratorView(null, fallback);
    expect(parsed.fromNarrator).toBe(false);
    expect(parsed.headline).toBe('兜底摘要');
    expect(parsed.tasks).toEqual([]);
  });

  it('坏 JSON → 退回兜底，不抛错', () => {
    const view: TeamView = {
      teamId: 'team_1',
      viewJson: '{ 这不是 json',
      viewHtml: null,
      prefsMd: null,
      asOfSeq: 12,
      updatedAt: nowIso,
    };
    const parsed = parseNarratorView(view, fallback);
    expect(parsed.fromNarrator).toBe(false);
    expect(parsed.headline).toBe('兜底摘要');
  });

  it('真实总览：读 headline/phase/asOfSeq/tasks/risks（含状态别名口径）', () => {
    const view: TeamView = {
      teamId: 'team_1',
      viewJson: JSON.stringify({
        headline: '正在裁剪工具组',
        phase: 'working',
        asOfSeq: 47,
        tasks: [
          { title: '数据层 v16', state: 'done', body: '七张表落地' },
          { title: '工具组', state: 'running', body: '审批闸在补测试' },
          { title: '合并顺序', state: 'blocked', body: '等你定' },
        ],
        risks: ['小研与小码都可能改到 executor.ts'],
      }),
      viewHtml: null,
      prefsMd: null,
      asOfSeq: 47,
      updatedAt: nowIso,
    };
    const parsed = parseNarratorView(view, fallback);
    expect(parsed.fromNarrator).toBe(true);
    expect(parsed.headline).toBe('正在裁剪工具组');
    expect(parsed.asOfSeq).toBe(47);
    expect(parsed.tasks.map((task) => task.state)).toEqual(['done', 'run', 'wait']);
    expect(parsed.risks).toHaveLength(1);
  });

  it('没有 tasks 时把 recent 当紧凑列表，不吃掉真实信息', () => {
    const view: TeamView = {
      teamId: 'team_1',
      viewJson: JSON.stringify({
        headline: 'h',
        asOfSeq: 3,
        recent: [{ seq: 1, from: '小研', preview: '做完了' }],
      }),
      viewHtml: null,
      prefsMd: null,
      asOfSeq: 3,
      updatedAt: nowIso,
    };
    const parsed = parseNarratorView(view, fallback);
    expect(parsed.tasks).toHaveLength(1);
    expect(parsed.tasks[0]?.body).toBe('做完了');
  });

  it('基础摘要用真实花名册算（干活人数），不数协调员与系统成员', () => {
    const summary = fallbackNarratorSummary(makeTeam(), MEMBERS, []);
    expect(summary.headline).toContain('2 人干活'); // 小研 + 小审
    expect(summary.phase).toBe('working');
  });
});

// ---------------------------------------------------------------- 沙箱外壳

describe('叙述者自定义页：CSP 与 64KB 字节口径', () => {
  it('注入 CSP：禁一切外链（模型写的页面等同不可信输入）', () => {
    const doc = buildSandboxDocument('<p>hi</p>');
    expect(doc).toContain('Content-Security-Policy');
    expect(doc).toContain("default-src 'none'");
    expect(doc).toContain("script-src 'unsafe-inline'");
    expect(doc).not.toContain('connect-src');
  });

  it('剥离模型声明的 CSP 并在 head 首部放入唯一宿主策略', () => {
    for (const attribute of [
      'http-equiv="Content-Security-Policy"',
      "HTTP-EQUIV = 'content-security-policy'",
      'http-equiv\n =\n Content-Security-Policy',
    ]) {
      const doc = buildSandboxDocument(`<html><head><meta ${attribute} content="default-src 'self'"><title>x</title></head><body><p>z</p></body></html>`);
      expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<title>'));
      expect(doc.match(/http-equiv\s*=\s*["']?content-security-policy/gi)).toHaveLength(1);
      expect(doc).toContain("default-src 'none'");
      expect(doc).not.toContain("default-src 'self'");
      expect(doc).toContain('<p>z</p>');
    }
  });

  it.each([
    ['<!DOCTYPE html><html>', '<head data-label="甲 > 乙">'],
    ["<html data-label='根 > 节点'>", "<HEAD\n data-label = '甲 > 乙'>"],
  ])('带引号属性的 head 后插入独立的宿主 CSP 标签 %#', (html, head) => {
    const prefix = html + head;
    const body = '<title>预览</title></head><body><p>正文</p></body></html>';
    const doc = buildSandboxDocument(prefix + body);

    expect(doc.startsWith(prefix)).toBe(true);
    const meta = /^<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(doc.slice(prefix.length));
    expect(meta?.[1]).toContain("default-src 'none';");
    expect(doc.slice(prefix.length + meta![0].length)).toBe(body);
  });

  it('体积按 UTF-8 字节算：22k 汉字就超 64KB（用 length 会漏）', () => {
    const html = '中'.repeat(22_000); // 22k 字符 ≈ 66KB
    const measured = measureViewHtml(html);
    expect(measured.bytes).toBeGreaterThan(TEAM_VIEW_MAX_BYTES);
    expect(measured.tooLarge).toBe(true);
    expect(measureViewHtml('<p>ok</p>').tooLarge).toBe(false);
  });
});

// ---------------------------------------------------------------- 显示模式与用量

describe('三档显示模式与用量口径', () => {
  it('只有三个合法档位，认不出的值回落自动档（默认）', () => {
    expect(isTeamDisplayMode('auto')).toBe(true);
    expect(isTeamDisplayMode('expanded')).toBe(true);
    expect(isTeamDisplayMode('collapsed')).toBe(true);
    expect(isTeamDisplayMode('dock')).toBe(false);
    expect(normalizeTeamDisplayMode('dock')).toBe('auto');
    expect(normalizeTeamDisplayMode(null)).toBe('auto');
  });

  it('allowNarrowCollapse=false 时即使窄容器也不触发徽章塌缩', () => {
    const plan = planCapsule({
      members: MEMBERS,
      messages: [],
      containerWidth: 240,
      hasDiff: true,
      allowNarrowCollapse: false,
    });
    expect(plan.narrow).toBe(false);
    expect(plan.badges.length).toBe(3);
  });

  it('团队合计 = 各成员之和；成员全 0 才回落后端合计', () => {
    const usage = [makeUsage(YAN, 100), makeUsage(SHEN, 50)];
    expect(teamTotalTokens(usage, makeTotals(9999))).toBe(150);
    expect(teamTotalTokens([], makeTotals(777))).toBe(777);
    expect(teamTotalTokens([], null)).toBe(0);
  });

  it('已移除多余的中栏常驻面板 TeamPanelDock 与旧持久化/传参', () => {
    expect(appSource + collaborationSource + workbenchActionsSource).not.toContain('TeamPanelDock');
    expect(appSource + collaborationSource + workbenchActionsSource).not.toContain('teamDisplayMode');
    expect(appSource + collaborationSource + workbenchActionsSource).not.toContain('teamDocked');
    expect(appSource + collaborationSource + workbenchActionsSource).not.toContain('teamDockVisible');
    expect(appSource + collaborationSource + workbenchActionsSource).not.toContain('handleSetTeamDisplayMode');
    expect(appSource + collaborationSource + workbenchActionsSource).not.toContain('useElementWidth');
    expect(appSource + collaborationSource + workbenchActionsSource).not.toContain('onClose={handleCloseWorkbench}');
    expect(storeSource).not.toContain('team-display-mode');
    expect(storeSource).not.toContain('loadTeamDisplayMode');
    expect(storeSource).not.toContain('saveTeamDisplayMode');
  });
});

// ---------------------------------------------------------------- 发帖与唤醒

describe('发帖：草稿归一与唤醒目标', () => {
  it('空内容/纯空白发不出去（按钮据此禁用）', () => {
    expect(normalizeBoardDraft('   ')).toBeNull();
    expect(normalizeBoardDraft(' 说话 ')).toBe('说话');
  });

  it('@成员 命中花名册（批量名也认）；@all 是广播；@#频道 不算成员', () => {
    const targets = detectMentionTargets('@小研 @小研-1 看下 @#前端 @all', [
      '小研',
      '小研-1',
      '小码',
    ]);
    expect(targets.members.sort()).toEqual(['小研', '小研-1']);
    expect(targets.broadcast).toBe(true);
    expect(targets.channels).toEqual(['前端']);
  });

  it('没人被点就什么都不唤醒（界面据此不显示「会叫醒」提示）', () => {
    const targets = detectMentionTargets('随便说一句', ['小研']);
    expect(targets.members).toEqual([]);
    expect(targets.broadcast).toBe(false);
  });
});

// ---------------------------------------------------------------- 徽章渲染

describe('徽章：方形机器人 + 六态角标（SSR 真渲染）', () => {
  const states: TeamDisplayState[] = [
    'working',
    'needs-you',
    'waiting-peer',
    'parked',
    'done',
    'stopped',
    'failed',
    'archived',
  ];

  it('八态都渲染出同一枚机器人徽章，只靠角标与透明度区分', () => {
    for (const state of states) {
      const html = renderToString(
        <TeamBadge role="executor" state={state} name="小研" size={26} />,
      );
      expect(html).toContain('data-team-badge="' + state + '"');
      expect(html).toContain('data-role="executor"');
      expect(html).toContain('小研 · 执行'); // 无障碍名称带人名与角色
    }
  });

  it('睡下与归档降透明，干活才有呼吸环，等你拍板才有 ! 角标', () => {
    const parked = renderToString(<TeamBadge role="executor" state="parked" name="小码" />);
    expect(parked).toContain('opacity:0.45');

    const working = renderToString(<TeamBadge role="executor" state="working" name="小研" />);
    expect(working).toContain('team-badge-breathe');

    const needsYou = renderToString(<TeamBadge role="verifier" state="needs-you" name="小审" />);
    expect(needsYou).toContain('team-badge-hop');
    expect(needsYou).toContain('team-badge-corner--ask');
  });

  it('角色语义色取令牌（蓝协调/绿执行/黄复核/灰叙述），不写 hex', () => {
    expect(TEAM_ROLE_TONE.coordinator).toBe('var(--status-readonly)');
    expect(TEAM_ROLE_TONE.executor).toBe('var(--status-success)');
    expect(TEAM_ROLE_TONE.verifier).toBe('var(--status-ask)');
    expect(TEAM_ROLE_TONE.narrator).toBe('var(--text-muted)');
    const html = renderToString(<TeamBadge role="coordinator" state="working" name="协调员" />);
    expect(html).toContain('var(--status-readonly)');
    expect(html).not.toMatch(/#[0-9a-f]{6}/i);
  });

  it('减少动效：动画元素根本不挂出来（不只是 CSS 覆盖）', () => {
    const html = renderToString(
      <TeamReducedMotionProvider reducedMotion>
        <TeamBadge role="executor" state="working" name="小研" />
        <TeamBadge role="verifier" state="needs-you" name="小审" />
      </TeamReducedMotionProvider>,
    );
    expect(html).not.toContain('team-badge-breathe');
    expect(html).not.toContain('team-badge-hop');
    // 角标仍在：信息不依赖动画。
    expect(html).toContain('team-badge-corner--ask');
  });

  it('徽章串：溢出计数只报没画出来的数量', () => {
    const html = renderToString(
      <TeamBadgeRow
        badges={[
          { memberId: 'a', name: '小研', role: 'executor', state: 'working' },
          { memberId: 'b', name: '小审', role: 'verifier', state: 'needs-you' },
        ]}
        overflow={2}
      />,
    );
    // React 会在 `+` 与数字之间插注释节点，所以断言用 data 属性 + 无障碍名，而不是拼字符串。
    expect(html).toContain('data-team-badge-overflow="2"');
    expect(html).toContain('还有 2 位成员');
  });
});

// ---------------------------------------------------------------- 源码门禁

/** 剥注释（保留字符串字面量内的 `//` 如 URL，防止误截断同行代码）：裁决留痕里会出现「禁金额」这类词，不能误判成界面文案。 */
function stripComments(src: string): string {
  return src.replace(
    /("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/.*$/gm,
    (_match, literal: string | undefined) => (literal ? literal : ''),
  );
}

/** 团队目录里的源码（?raw 逐一引入；新增文件时这里要同步，漏了门禁会静默漏查）。 */
const TEAM_SOURCES: ReadonlyArray<{ label: string; source: string }> = [
  { label: 'TeamBoardView.tsx', source: boardSource },
  { label: 'TeamCollaborationActions.tsx', source: actionsSource },
  { label: 'TeamMemberSessionView.tsx', source: memberSessionSource },
  { label: 'team-badge.tsx', source: badgeSource },
  { label: 'team-store.ts', source: storeSource },
  { label: 'team-view-model.ts', source: viewModelSource },
  { label: 'team-motion.tsx', source: motionSource },
  { label: 'team-approvals.ts', source: approvalsSource },
  { label: 'TeamApprovalDrawer.tsx', source: drawerSource },
];

/**
 * 从源码里抽出「用户真能看见的文案」：含中文的字符串字面量 + JSX 文本节点。
 *
 * 为什么不能对整份源码查禁用词：代码标识符（`releaseMemberWorkspace`、
 * `busyAction='release'`）含子串 `lease`，但它不是界面文案——对整源查会误报，
 * 逼着人把合法标识符改名来迁就门禁，那是本末倒置。门禁的本意是
 * 「内部术语不进**界面文案**」。
 *
 * 判据：本产品的界面文案一律中文（对外中文铁令）。
 * - 字符串字面量：只取含中文的（'release'/'members' 这类纯 ASCII 是代码 key，放行）；
 * - JSX 文本节点：只取 `>文本<` 之间且含中文的（属性里的表达式、import 语句、
 *   回调函数体都不是文本节点，天然排除——否则 releaseMemberWorkspace 会被误当文案）。
 * 反证用例钉住：lease 进中文案必被抓、release 标识符必放行。
 */
function userFacingText(src: string): string {
  const noComments = stripComments(src);
  const literals = [...noComments.matchAll(/(['"`])((?:(?!\1)[^\\]|\\.)*?)\1/g)]
    .map((m) => m[2] ?? '')
    .filter((text) => /[\u4e00-\u9fa5]/.test(text))
    .join('\n');
  const jsxTextNodes = [...noComments.matchAll(/>([^<>{}]+)</g)]
    .map((m) => m[1] ?? '')
    .filter((text) => /[\u4e00-\u9fa5]/.test(text))
    .join('\n');
  return `${literals}\n${jsxTextNodes}`;
}

describe('源码门禁：文案纪律与按键化铁律', () => {
  it('团队组件的界面文案不出现金额、Swarm、内部术语（租约/lease）', () => {
    for (const file of TEAM_SOURCES) {
      // 禁用词清单本体就在 view-model 里，跳过它自己。
      if (file.label === 'team-view-model.ts') continue;
      const hits = findForbiddenWords(userFacingText(file.source));
      expect(hits, `${file.label} 界面文案命中禁用词 ${hits.join(',')}`).toEqual([]);
    }
    // 胶囊也在同一道门禁内：它是用户天天看见的那一块。
    expect(findForbiddenWords(userFacingText(capsuleSource + railSource + railTeamSource))).toEqual([]);
  });

  it('禁用词门禁有能力红：真把内部词写进文案必须被抓到', () => {
    // 反证（防止门禁被放宽成永远绿）：lease 进文案 → 命中；release 标识符 → 放行。
    expect(findForbiddenWords(userFacingText("const x = '租约 lease 内部词';"))).toContain('lease');
    expect(findForbiddenWords(userFacingText('function releaseMemberWorkspace() {}'))).toEqual([]);
    expect(findForbiddenWords(userFacingText("busyAction === 'release'"))).toEqual([]);
  });

  it('禁用词清单本身可用（防止门禁被悄悄放空）', () => {
    expect(TEAM_UI_FORBIDDEN_WORDS).toContain('Swarm');
    expect(findForbiddenWords('这里显示金额 ¥12')).toEqual(['金额']);
    expect(findForbiddenWords('普通文案没问题')).toEqual([]);
  });

  it('看板、子会话旁观与胶囊里没有「纯文字下划线链接」式操作入口，且 CSS 零硬编码 hex', () => {
    for (const source of [boardSource, memberSessionSource, capsuleSource, railSource, railTeamSource]) {
      // 历史遗留的纯文字链接样式不许回流；功能入口一律 button/Button/IconButton/DropdownItem。
      expect(source).not.toContain('link-quiet');
      expect(source).not.toMatch(/<a\s+href=/);
    }
    expect(cssSource).not.toMatch(/#[0-9a-f]{3,8}/i);
  });

  it('操作入口都带图标：主按键有 leftIcon，行内停人有 Square 图标', () => {
    // ??raw 导入会带 BOM，先剥掉再匹配，否则第一条断言会因为首字符不是 '<' 而误报。
    const board = boardSource.replace(/^\uFEFF/, '');
    const capsule = capsuleSource.replace(/^\uFEFF/, '');
    // 列表页/抽屉里每个功能入口都必须挂 leftIcon（图标名可有多种，断言「有 leftIcon 且紧跟图标」）。
    expect(board).toMatch(/leftIcon=\{\s*<[A-Z][A-Za-z0-9]*\s/);
    // 逐条点名关键入口的图标，防止有人把某个按钮改成纯文字。
    for (const icon of ['LayoutGrid', 'Square', 'Play', 'Send', 'Users', 'Braces']) {
      expect(board, `看板缺少带图标的入口：${icon}`).toContain(icon);
    }
    // 行内「停下」与头部主按键在两侧都存在；结束目标收归输入台外沿右上仪表盘并保留 Check 图标。
    expect(capsule).toMatch(/leftIcon=\{\s*<LayoutGrid\s/);
    expect(capsule).toContain('leftIcon={<Square');
    expect(railSource).toContain('leftIcon={<Check');
    expect(railTeamSource).toContain('leftIcon={<LayoutGrid');
    expect(railTeamSource).toContain('leftIcon={<Square');
    // 看板协作操作拆分子组件同样受按键化铁律约束（逐按键核对）。
    const actions = actionsSource.replace(/^\uFEFF/, '');
    expect(actions).toMatch(/key: 'add', title: t\('team\.addTeamMember'\), icon: <UserPlus/);
    expect(actions).toMatch(/key: 'roster', title: t\('team\.saveRoster'\), icon: <Save/);
    expect(actions).toMatch(/<Button key=\{key\}[^>]*leftIcon=\{icon\}/);
    expect(actions).toMatch(/<DropdownItem key=\{key\}[^>]*icon=\{icon\}/);
    expect(actions).toMatch(/leftIcon=\{\s*<RotateCcw[\s\S]*t\('team\.reload'\)/);
  });

  it('输入台上栏按自身容器宽度退让，并保留看板的窄窗阈值', () => {
    expect(TEAM_CAPSULE_WIDTH.wide).toBe(300);
    expect(TEAM_CAPSULE_WIDTH.narrow).toBe(240);
    expect(TEAM_NARROW_CONTAINER_PX).toBe(480);
    expect(railSource).toContain('composer-twin-rail-right');
    expect(railSource).toContain('composer-twin-rail-lbl');
    expect(railSource).not.toContain('window.innerWidth');
  });

  it('既有分节未被破坏：目标收归输入台仪表盘，待办、状态与路径、文件更改、授权记录四节仍在', () => {
    expect(composerWorkBarSource).toContain('<ComposerTwinRail');
    expect(railSource).toContain("t('chat.twinRailGoal')");
    expect(railSource).toContain("t('chat.modeDashboardEndGoal')");
    expect(railSource).toContain('data-twin-rail-item="todos"');
    expect(railSource).toContain('{leftLabel}');
    expect(railSource).toContain('{workspaceRoot}');
    expect(railSource).toMatch(/<StatusCapsuleSections\s+fileChanges=\{fileChanges\}/);
    expect(capsuleSectionsSource).toContain('<CapsuleGroup section="file-changes" title="team.fileChanges"');
    expect(capsuleSectionsSource).toContain('{t(title)}');
    expect(railSource).toContain("{t('team.auditCount', { count: approvalAudits.length })}");
    expect(railTeamSource).toContain("{t('team.noRecords')}");
    expect(translate('zh-CN', 'team.goalSummary', { objective: '完成回归' })).toBe('目标 · 完成回归');
    expect(translate('zh-CN', 'team.goalStatus', { status: '进行中' })).toBe('目标 · 进行中');
    expect(translate('zh-CN', 'team.todosProgress', { completed: 2, total: 3 })).toBe('待办 2/3');
    expect(translate('zh-CN', 'team.auditCount', { count: 2 })).toBe('最近授权记录（2）');
    expect(translate('zh-CN', 'team.noRecords')).toBe('暂无记录');
    expect(translate('zh-CN', 'team.fileChanges')).toBe('文件更改');
  });

  it('团队页签是原生页签：枚举、标题真源、元数据与拖出说明四处一致', () => {
    expect(WORKBENCH_TAB_KINDS).toContain('team');
    expect(workbenchWindowSource).toContain("team: translate('zh-CN', 'common.workbenchTab.team')");
    expect(workbenchTabTitle('team')).toBe('团队');
    expect(translate('en-US', 'common.workbenchTab.team')).toBe('Team');
    expect(tabMetaSource).toMatch(/team:\s*\{\s*title: WORKBENCH_TAB_TITLES\.team,/);
    expect(TAB_KIND_META.team.title).toBe(workbenchTabTitle('team'));
    // 拖出窗口不承载看板：如实说明，不留空白。
    const teamTabContent = tabContentSource.match(/case 'team':([\s\S]*?)(?=\n\s*case )/)?.[1];
    expect(teamTabContent).toContain("t('workbench.teamMainOnly')");
    expect(translate('zh-CN', 'workbench.teamMainOnly')).toBe('团队看板在主窗口的工作台里使用，不支持拖出为独立窗口。');
  });

  it('UsageBar 挂载点已接 team prop（不传即零回归）', () => {
    expect(appSource).toContain('team={teamUsageForBar}');
    expect(sidePanelSource).toContain('team={teamUsage}');
    expect(sidePanelSource).toContain('useTeamSnapshot(sideSessionId)');
    expect(appSource).not.toContain('teamUsage={teamUsageForBar}');
  });

  it('团队快捷键复用团队命令，保留看板单例和原有入口', () => {
    expect(shortcutDefinitions.find(shortcut => shortcut.id === 'session.openTeam')?.defaultKey).toBe('Ctrl+Shift+T');
    expect(desktopCommandsSource).toContain("actions['session.openTeam'] = () => slash('open_team')");
    expect(workbenchActionsSource).toContain("kind === 'side-chat' || kind === 'team'");
    expect(appSource).toContain('handleOpenTeamBoard');
    // 建队自动开一次（GenUI 先例），且不会「关掉又被弹出来」。
    expect(collaborationSource).toContain('teamAutoOpenedRef');
    // 三个入口齐备：胶囊团队卡、空态组建按钮、页签菜单（Meta 里有 team 即进菜单）。
    expect(appSource).toContain('onOpenTeamBoard={handleOpenTeamBoard}');
    expect(appSource).toContain('onCreateTeam');
  });

  it('看板不出现假的系统成员开关：只有真可用的动作才进菜单', () => {
    // 叙述者/监哨在宿主没有 bridge 入口时只呈现状态，不做点了没反应的开关。
    expect(capsuleSource).not.toContain('叙述者总览');
    expect(capsuleSource).not.toContain('monitorEnabled');
    const teamMenu = capsuleSource.match(/<DropdownMenu\b[\s\S]*?<\/DropdownMenu>/)?.[0] ?? '';
    const menuItems = teamMenu.match(/<DropdownItem\b[\s\S]*?^\s*\/>/gm) ?? [];
    expect(menuItems).toHaveLength(2);
    const [readonlyItem, disbandItem] = menuItems;
    expect(readonlyItem).toContain("title={t('team.teamReadonly')}");
    expect(readonlyItem).toContain('disabled={!onToggleReadonly}');
    expect(readonlyItem).toContain('onSelect={() => onToggleReadonly?.(!team.teamReadonly)}');
    expect(disbandItem).toContain("title={t('team.disbandTeam')}");
    expect(disbandItem).toContain('disabled={!onDisband}');
    expect(disbandItem).toContain('onSelect={() => onDisband?.()}');
    expect(railTeamSource).toContain('onClick={() => setConfirmDisband(true)}');
    expect(railTeamSource).toContain('open={confirmDisband}');
    expect(railTeamSource).toContain("runTeamAction('disband', onDisbandTeam)");
    expect(translate('zh-CN', 'team.teamReadonly')).toBe('全队只读');
    expect(translate('zh-CN', 'team.disbandTeam')).toBe('解散团队…');
  });

  it('回放控制条只在点开后才出现（默认不占空间）', () => {
    expect(boardSource).toContain("t('team.replayCollaboration')");
    expect(translate('zh-CN', 'team.replayCollaboration')).toBe('回放这场协作');
    expect(boardSource).toContain('replayOpen ?');
    // 速度档位覆盖 0.5~8×。
    expect(boardSource).toContain('[0.5, 1, 2, 4, 8]');
  });

  it('看板不把内核英文名漏到界面（协调员必须显示为中文）', () => {
    expect(boardSource).toContain('memberDisplayName(member)');
    // 原始 member.name 只允许出现在「按名寻址/过滤」这类数据通道里，不得直接渲染。
    expect(boardSource).not.toMatch(/>\s*\{member\.name\}\s*</);
  });

  it('能力判据 fail-closed：关键通道缺一个就按「宿主未提供团队」处理', () => {
    // 只查 teamGetBySession 等于「门开着但屋里没家具」：界面会放到就绪态，
    // 然后在真调用 teamRead/teamPost 时炸成「读取团队信息失败」——
    // 用户看到坏面板而不是「这个宿主不支持团队」的如实说明。
    expect(storeSource).toContain('REQUIRED_TEAM_HOST_METHODS');
    for (const method of ['teamGetBySession', 'teamRead', 'teamStatus', 'teamPost', 'teamStopAll']) {
      expect(storeSource, `关键通道 ${method} 未进判据`).toContain(method);
    }
    // 判据必须 every()，不能 some()/单一 ===。
    expect(storeSource).toMatch(/REQUIRED_TEAM_HOST_METHODS\.every/);
    // 缺失清单要能说出来（排障与文案用），不能只报「不支持」。
    expect(storeSource).toContain('missingTeamHostMethods');
    expect(boardSource).toContain('unsupportedDetail');
  });

  it('成员审批上浮（P0-2）：只查成员会话、必须带成员 sessionId 提交', () => {
    // 这条修的是 e2e 实测的致命 P0：成员在默认 ask 档触发审批，
    // 请求挂在成员会话上，界面只按协调会话拉 → 用户永远看不到 → 120s 静默超时。
    expect(approvalsSource).toContain('approvalProbeMembers');
    // 必须排除协调员（它有自己的审批卡，重复拉会出现两张卡）。
    expect(approvalsSource).toMatch(/role !== 'coordinator'/);
    // 必须排除已归档成员（会话可能已销毁，白查还会报错）。
    expect(approvalsSource).toMatch(/state !== 'killed'/);
    // 答复必须带成员会话 id —— 内核按它校验归属，传协调会话会被判「不匹配」。
    expect(approvalsSource).toContain('sessionId: input.sessionId');
    expect(approvalsSource).toMatch(/submitInteractiveApproval|respondApproval/);
    // 单个会话查失败不能让整块看不到（逐个吞错）。
    expect(approvalsSource).toMatch(/catch \{[\s\S]{0,200}return \[\];/);
  });

  it('审批文案是人话：不出现 timedOut / crossWorkspace / default 这类内部词', () => {
    const keys = ['team.approvalReadFile', 'team.approvalAccessOutsideWorkspace', 'team.approvalOutsideWorkspaceNote', 'team.approvalExpired'] as const;
    for (const locale of ['zh-CN', 'en-US'] as const) {
      for (const key of keys) {
        expect(approvalsSource + drawerSource).toContain(`t('${key}')`);
        expect(translate(locale, key)).not.toMatch(/timedOut|crossWorkspace|default/);
      }
    }
    expect(approvalsSource).toContain('APPROVAL_ACTION_LABELS');
    expect(drawerSource).toContain("t('team.pendingApprovalOrder'");
    expect(translate('zh-CN', 'team.pendingApprovalOrder', { count: 2 })).toBe('2 条等你决定 · 按影响从大到小排');
  });

  it('审批入口按键化：提示条是按钮、抽屉有批准/拒绝实体键', () => {
    expect(drawerSource).toContain('ApprovalBannerButton');
    expect(drawerSource).toContain('leftIcon={<Check');
    expect(drawerSource).toContain('leftIcon={<X');
    // 不许退化成纯文字链接。
    expect(drawerSource).not.toContain('link-quiet');
    expect(drawerSource).not.toMatch(/<a\s+href=/);
    // 看板要把提示条挂到头部，并把 approvals 做成第四抽屉。
    expect(boardSource).toContain("'approvals'");
    expect(boardSource).toContain('ApprovalDrawer');
    expect(boardSource).toContain('useMemberPendingApprovals');
  });

  it('审批上浮接聚合通道与事件（P0-2）：不靠逐会话轮询当主路径', () => {
    // 宿主已提供 teamListPendingApprovals 聚合 + TEAM_EVENT approval 事件，
    // 渲染层必须消费它们（事件最快路径 + 聚合对账），逐会话只作旧宿主回退。
    expect(approvalsSource).toContain('teamListPendingApprovals');
    expect(approvalsSource).toMatch(/event\.type !== 'approval'/);
    expect(approvalsSource).toContain('onTeamEvent');
    // 结果态要留痕（已批准/已拒绝/已超时转结果态，不凭空蒸发）。
    expect(approvalsSource).toContain('TEAM_APPROVAL_SETTLED_TTL_MS');
    expect(drawerSource).toContain("t('team.approvalExpired'");
    // 全类型自适应文案：不只写文件。
    expect(approvalsSource).toContain('approvalActionNote');
    for (const key of ['write', 'delete', 'exec', 'crossWorkspace', 'sensitiveRead', 'network']) {
      expect(approvalsSource, `缺类型 ${key} 的自适应文案`).toContain(`case '${key}'`);
    }
  });

  it('审批直达多处同源：胶囊团队卡 / 看板 / 成员子会话旁观都挂同一套审批数据', () => {
    // 胶囊：团队卡下方紧凑批准/拒绝行 + 触发器盾牌计数。
    expect(capsuleSource).toContain('useMemberPendingApprovals');
    expect(capsuleSource).toMatch(/\{approvals\.length > 0 \? \([\s\S]*?\{t\('team\.membersAwaitingApproval'\)\}[\s\S]*?\{approvals\.map\(\(approval\) => \(\s*<ApprovalInlineRow/);
    expect(translate('zh-CN', 'team.membersAwaitingApproval')).toBe('有成员等你批准');
    expect(capsuleSource).toMatch(/approvals=\{approvalWatch\.approvals\}\s+onRespondApproval=\{respondApproval\}/);
    expect(capsuleSource).toContain('onRespond={(decision) => onRespondApproval?.(approval, decision)}');
    expect(capsuleSource).toMatch(/respondMemberApproval\(\{\s*sessionId: approval\.sessionId,\s*approvalId: approval\.request\.id,\s*decision,/);
    // 看板与成员子会话旁观：直接就地可答。
    expect(boardSource).toContain('useMemberPendingApprovals');
    expect(boardSource).toContain('ApprovalBannerButton');
    expect(memberSessionSource).toContain('respondMemberApproval');
    // 胶囊把「正卡审批」算进最紧急态（状态点/摘要冒头）。
    expect(capsuleSource).toMatch(/mostUrgentState\(teamMembers, teamMessages, approvalWatch\.pendingMemberIds\)/);
  });

  it('kill 确认缝（#231 P1-a）：副本被保留必须弹二次确认，不静默', () => {
    // store 不吞 warning：返回体带 workspaceWarning/uncommittedCount。
    expect(storeSource).toContain('workspaceWarning');
    expect(storeSource).toContain('uncommittedCount');
    expect(storeSource).toContain('releaseMemberWorkspace');
    expect(storeSource).toContain('teamReleaseWorkspace');
    // 看板：保留警示 → 二次确认弹窗（保留去看看 / 放弃并清理），文案含「无法恢复」。
    expect(boardSource).toContain('killRetained');
    expect(translate('zh-CN', 'team.worktreeRetainedDescription')).toContain('清理副本会丢失未提交的改动');
    expect(translate('en-US', 'team.uncommittedChanges', { count: 3 })).toBe('Uncommitted changes: 3');
    expect(boardSource).toContain("t('team.worktreeRetainedDescription'");
    expect(boardSource).toContain("t('team.uncommittedChanges'");
    expect(boardSource).toContain("t('team.keepWorktreeAndOpen'");
    expect(boardSource).toContain("t('team.discardAndCleanWorktree'");
    // force=true 只在用户明确点「放弃并清理」后调用。
    expect(boardSource).toMatch(/releaseMemberWorkspace\(sessionId, team\.id, retained\.member\.id, true\)/);
  });

  it('U2 门禁：原始数据抽屉页签必须中文映射，禁 {key} 裸渲染英文', () => {
    expect(boardSource).toContain('RAW_TAB_LABELS');
    expect(boardSource).toContain("get members() { return t('team.members'); }");
    expect(boardSource).toContain("get board() { return t('team.messageBoard'); }");
    expect(boardSource).toContain("get view() { return t('team.rawOverview'); }");
    expect(boardSource).toContain('{RAW_TAB_LABELS[key]}');
    expect(translate('zh-CN', 'team.rawOverview')).toBe('总览');
    expect(translate('en-US', 'team.rawOverview')).toBe('Overview');
    // 不许再出现把英文 key 直接当文案渲染的写法。
    expect(boardSource).not.toMatch(/>\s*\{key\}\s*</);
  });
});

// ---------------------------------------------------------------- P0/P1 修复回归

async function withMockHostBridge<T>(
  mockBridge: Record<string, unknown>,
  fn: () => Promise<T>,
): Promise<T> {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    jiushililu: {
      listSessions: async () => [],
      teamGetBySession: async () => null,
      ...mockBridge,
    },
  };
  __resetTeamStoreForTests();
  try {
    return await fn();
  } finally {
    __resetTeamStoreForTests();
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
}

describe('P0/P1 团队修复回归：合并拒绝、全入口建队与模板消费', () => {
  it('mergeMemberBranch：宿主返回 merged:false 时绝不报「合并已完成」，必须返回 ok:false 与拒绝原因', async () => {
    const result = await withMockHostBridge(
      {
        teamMergeBranch: async () => ({
          merged: false,
          message: '主副本有未提交改动',
        }),
      },
      () => mergeMemberBranch('sess_main', 'team_1', 'member_小研'),
    );
    expect(result.ok).toBe(false);
    expect(result.message).toContain('主副本有未提交改动');
    expect(result.message).not.toContain('合并已完成');
  });

  it('mergeMemberBranch：宿主返回 merged:true 时返回 ok:true 与宿主消息', async () => {
    const result = await withMockHostBridge(
      {
        teamMergeBranch: async () => ({
          merged: true,
          message: '已快进合并小研的改动',
        }),
      },
      () => mergeMemberBranch('sess_main', 'team_1', 'member_小研'),
    );
    expect(result.ok).toBe(true);
    expect(result.message).toBe('已快进合并小研的改动');
  });

  it('stopTeamMember 与 setSystemMemberEnabled 也不吞业务拒绝标志', async () => {
    const stopRes = await withMockHostBridge(
      { teamStopMember: async () => ({ stopped: false }) },
      () => stopTeamMember('sess_main', 'team_1', 'member_小研'),
    );
    expect(stopRes.ok).toBe(false);

    const sysRes = await withMockHostBridge(
      { teamSetSystemMember: async () => ({ role: 'narrator', enabled: false }) },
      () => setSystemMemberEnabled('sess_main', 'team_1', 'narrator', true),
    );
    expect(sysRes.ok).toBe(false);
    expect(sysRes.message).toContain('未改变');
  });

  it('STARTER_TAB_KINDS 包含 team，右工作台 + 菜单与空态可直达团队看板', () => {
    expect(STARTER_TAB_KINDS).toContain('team');
    expect(TAB_KIND_META.team.title).toBe('团队');
  });

  it('无队态提供真实建队与看板入口，输入台替代旧顶栏接线', () => {
    const html = renderToString(
      <TeamEmptyCard busy={null} onCreateTeam={() => undefined} onOpenBoard={() => undefined} />,
    ).replace(/<!-- -->/g, '');
    expect(html).toContain('<button');
    expect(html).toContain('组建团队');
    expect(html).toContain('看板');
    expect(html).not.toContain('link-quiet');
    expect(railTeamSource).toContain('<TeamEmptyCard');
    expect(railTeamSource).toContain('await onCreateTeam()');
    expect(chatHeaderSource).not.toContain('onCreateTeam');
    expect(appSource).toContain('<ComposerTwinRailTeam');
    expect(appSource).toContain('onCreateTeam={teamHostAvailable ? handleCreateTeam : undefined}');
  });


  it('审批答复用原始会话标识，能本地化新旧宿主的错误', async () => {
    const originalLocale = getLocale();
    const input = { sessionId: 'sess_member', approvalId: 'approval_1', decision: 'denied', reason: 'Needs review' } as const;
    const calls: unknown[] = [];
    try {
      setActiveLocale('en-US');
      await withMockHostBridge({ respondApproval: async (value: unknown) => {
        calls.push(value);
        throw new Error('审批等待超时');
      } }, async () => {
        expect(await respondMemberApproval(input)).toEqual({ ok: false, message: translate('en-US', 'team.approvalRequestExpired') });
      });
      expect(calls).toEqual([input]);
      setActiveLocale('zh-CN');
      await withMockHostBridge({ respondApproval: async () => {
        throw Object.assign(new Error('internal'), { code: 'APPROVAL_MISMATCH' });
      } }, async () => {
        expect(await respondMemberApproval(input)).toEqual({ ok: false, message: translate('zh-CN', 'team.approvalWrongSession') });
      });
    } finally {
      setActiveLocale(originalLocale);
    }
  });

  it('TeamBoardView 空态支持未归档模板列表、无假条目、零阻力建队与 templateId 透传', async () => {
    const activeTemplate: TeamTemplate = {
      id: 'tpl_front',
      name: '双人改前端',
      members: [
        {
          name: '小研',
          role: 'executor',
          modelId: null,
          enableWrite: true,
          enableMcp: false,
          enableSubagent: false,
          workspaceMode: 'share',
          brief: null,
        },
      ],
      defaultReadonly: false,
      createdAt: nowIso,
      archivedAt: null,
    };
    const archivedTemplate: TeamTemplate = {
      ...activeTemplate,
      id: 'tpl_old',
      name: '已归档旧模板',
      archivedAt: nowIso,
    };

    const withTemplatesHtml = renderToString(
      <TeamBoardView
        sessionId="sess_main"
        snapshot={EMPTY_TEAM_SNAPSHOT}
        modelOptions={[]}
        initialTemplates={[activeTemplate, archivedTemplate]}
        onCreateTeam={() => undefined}
      />,
    ).replace(/<!-- -->/g, '');
    expect(withTemplatesHtml).toContain('aria-label="团队名称"');
    expect(withTemplatesHtml).toContain('空队');
    expect(withTemplatesHtml).toContain('双人改前端');
    expect(withTemplatesHtml).not.toContain('已归档旧模板');
    expect(withTemplatesHtml).toContain('组建团队');

    // 无模板时不显示假条目，仍可一键直接组建团队
    const emptyTemplatesHtml = renderToString(
      <TeamBoardView
        sessionId="sess_main"
        snapshot={EMPTY_TEAM_SNAPSHOT}
        modelOptions={[]}
        initialTemplates={[]}
        onCreateTeam={() => undefined}
      />,
    ).replace(/<!-- -->/g, '');
    expect(emptyTemplatesHtml).not.toContain('双人改前端');
    expect(emptyTemplatesHtml).toContain('组建团队');

    // 表单载荷构造：默认空队 / 选模板沿用模板名作默认队名 / 自定义队名覆盖
    expect(
      buildCreateTeamInput({
        titleDraft: '',
        selectedTemplateId: null,
        templates: [activeTemplate],
      }),
    ).toEqual({ title: '团队', templateId: null });

    expect(
      buildCreateTeamInput({
        titleDraft: '   ',
        selectedTemplateId: 'tpl_front',
        templates: [activeTemplate],
      }),
    ).toEqual({ title: '双人改前端', templateId: 'tpl_front' });

    expect(
      buildCreateTeamInput({
        titleDraft: '专项攻坚',
        selectedTemplateId: 'tpl_front',
        templates: [activeTemplate],
      }),
    ).toEqual({ title: '专项攻坚', templateId: 'tpl_front' });

    // store 层透传 templateId 与过滤已归档模板
    let capturedCreateInput: unknown = null;
    await withMockHostBridge(
      {
        teamTemplateList: async () => [activeTemplate, archivedTemplate],
        teamCreate: async (input: unknown) => {
          capturedCreateInput = input;
          return makeTeam({ id: 'team_new', title: '双人改前端' });
        },
      },
      async () => {
        const loaded = await listTeamTemplates();
        expect(loaded.map((t) => t.id)).toEqual(['tpl_front']);
        const res = await createTeam('sess_main', {
          title: '双人改前端',
          templateId: 'tpl_front',
        });
        expect(res.ok).toBe(true);
      },
    );
    expect(capturedCreateInput).toEqual({
      coordinatorSessionId: 'sess_main',
      title: '双人改前端',
      templateId: 'tpl_front',
    });
  });
});

// ---------------------------------------------------------------- v3 团队看板重构回归

describe('v3 团队看板重构：水平标签、成员页分组、子会话旁观与缺陷修复', () => {
  function readySnapshot(overrides: Partial<TeamSnapshot> = {}): TeamSnapshot {
    const team = makeTeam();
    const members = [
      COORDINATOR,
      YAN,
      MA,
      SHEN,
      makeMember({ name: '已归档成员', state: 'killed' }),
    ];
    return {
      phase: 'ready',
      error: null,
      team,
      status: {
        team,
        members,
        channels: [{ teamId: team.id, name: 'main', members: [], createdBy: 'coordinator', createdAt: nowIso }],
        boardHeadSeq: 2,
        memberUsage: [makeUsage(YAN, 1200)],
        totalUsage: makeTotals(1200),
      },
      messages: [
        makeMessage({ seq: 1, sender: 'coordinator', text: '@小研 开始干活', mentions: ['小研'] }),
        makeMessage({
          seq: 2,
          sender: '小研',
          text: '这是一条非常长的留言，用于验证长留言默认折叠并带展开全文按钮，绝对不再被 line-clamp-3 硬截断导致看不全内容。'.repeat(3),
        }),
      ],
      view: null,
      lastSeenSeq: 1,
      loadedAt: Date.now(),
      ...overrides,
    };
  }

  it('同一份看板快照以当前语言呈现历史阶段与系统名称', () => {
    const originalLocale = getLocale();
    const snapshot = readySnapshot();
    const view = <TeamBoardView sessionId="sess_main" snapshot={snapshot} modelOptions={[]} initialTab="members" />;
    try {
      setActiveLocale('en-US');
      expect(renderToString(view)).toContain('Search members');
      expect(renderToString(view)).toContain('Coordinator');
      expect(formatNarratorPhase('受阻')).toBe('Blocked');
      expect(formatNarratorPhase('已完成')).toBe('Completed');
      expect(formatNarratorPhase('  WORKING  ')).toBe('In progress');
      expect(teamDisplayTitle(AUTOMATIC_TEAM_TITLE)).toBe('Automatic team');
      expect(teamDisplayTitle(undefined)).toBe('Team');
      expect(buildCreateTeamInput({ titleDraft: '', selectedTemplateId: null, templates: [] }).title).toBe('团队');

      setActiveLocale('zh-CN');
      expect(renderToString(view)).toContain('搜索成员');
      expect(renderToString(view)).toContain('协调员');
      expect(formatNarratorPhase('Waiting for a teammate')).toBe('等待队友');
      expect(formatNarratorPhase('  IN PROGRESS  ')).toBe('进行中');
      expect(formatNarratorPhase('阶段 3/5')).toBe('阶段 3/5');
      expect(formatNarratorPhase('constructor')).toBe('进行中');
      expect(teamDisplayTitle(AUTOMATIC_TEAM_TITLE)).toBe('即时自动编队');
      expect(COORDINATOR.name).toBe('coordinator');
    } finally {
      setActiveLocale(originalLocale);
    }
  });

  it('平级水平下划线标签架构：移除冗余关闭按钮、底部重复栏与 Enter 发送碎碎念', () => {
    const html = renderToString(
      <TeamBoardView sessionId="sess_main" snapshot={readySnapshot()} modelOptions={[]} />,
    ).replace(/<!-- -->/g, '');
    expect(html).toContain('role="tablist"');
    expect(html).toContain('概览');
    expect(html).toContain('留言板');
    expect(html).toContain('成员');
    expect(html).toContain('关系图');
    expect(html).not.toContain('关闭团队看板');
    expect(html).not.toContain('成员与用量');
    expect(html).not.toContain('展开摘要');
    expect(html).not.toContain('Enter 发送 · Shift+Enter 换行');
  });

  it('留言板去掉 line-clamp-3 硬截断，长留言默认折叠并带「展开全文」实体按钮', () => {
    expect(boardSource).not.toContain('line-clamp-3');
    const html = renderToString(
      <TeamBoardView sessionId="sess_main" snapshot={readySnapshot()} modelOptions={[]} initialTab="feed" />,
    ).replace(/<!-- -->/g, '');
    expect(html).toContain('team-msg-body--clamped');
    expect(html).toContain('展开全文');
  });

  it('成员页：协调员置顶 + 工作中/待命/已归档分组 + 搜索框 + 全队只读不禁用停下与终止', () => {
    const snap = readySnapshot({
      team: makeTeam({ teamReadonly: true }),
    });
    const html = renderToString(
      <TeamBoardView sessionId="sess_main" snapshot={snap} modelOptions={[]} initialTab="members" />,
    ).replace(/<!-- -->/g, '');
    expect(html).toContain('搜索成员名、角色、模型或任务…');
    expect(html).toContain('协调员');
    expect(html).toContain('工作中');
    expect(html).toContain('待命');
    expect(html).toContain('已归档');
    expect(html).toContain('看会话');
    // P1 修复门禁：MemberRow 绝不再接收或消费 teamReadonly 禁用停下/终止。
    expect(boardSource).not.toMatch(/disabled=\{teamReadonly/);
    expect(boardSource).not.toMatch(/teamReadonly=\{team\.teamReadonly\}/);
  });

  it('概览页：阶段词中文映射（无英文 idle）且叙述者未就位时不渲染「给叙述者反馈」', () => {
    expect(formatNarratorPhase('idle')).toBe('待命');
    expect(formatNarratorPhase('working')).toBe('进行中');
    expect(formatNarratorPhase('running')).toBe('进行中');
    expect(formatNarratorPhase('blocked')).toBe('受阻');
    expect(formatNarratorPhase('done')).toBe('已完成');

    const noNarratorWorkingHtml = renderToString(
      <TeamBoardView sessionId="sess_main" snapshot={readySnapshot()} modelOptions={[]} initialTab="overview" />,
    ).replace(/<!-- -->/g, '');
    expect(noNarratorWorkingHtml).toContain('进行中');
    expect(noNarratorWorkingHtml).not.toMatch(/>\s*working\s*</);
    expect(noNarratorWorkingHtml).not.toContain('给叙述者反馈');

    // 当全部成员待命（fallbackNarratorSummary 返回 phase: 'idle'）时，界面映射为「待命」而非英文 idle。
    const idleSnap = readySnapshot();
    idleSnap.status = {
      ...idleSnap.status!,
      members: [COORDINATOR, MA],
    };
    const idleHtml = renderToString(
      <TeamBoardView sessionId="sess_main" snapshot={idleSnap} modelOptions={[]} initialTab="overview" />,
    ).replace(/<!-- -->/g, '');
    expect(idleHtml).toContain('待命');
    expect(idleHtml).not.toMatch(/>\s*idle\s*</);
    expect(idleHtml).not.toContain('给叙述者反馈');

    const withNarratorSnap = readySnapshot();
    withNarratorSnap.status = {
      ...withNarratorSnap.status!,
      members: [...withNarratorSnap.status!.members, NARRATOR],
    };
    const withNarratorHtml = renderToString(
      <TeamBoardView sessionId="sess_main" snapshot={withNarratorSnap} modelOptions={[]} initialTab="overview" />,
    ).replace(/<!-- -->/g, '');
    expect(withNarratorHtml).toContain('给叙述者反馈');
  });

  it('notice 自动消散 4500ms 定时器带清理函数，关系图点击节点进入子会话', () => {
    expect(boardSource).toContain('4500');
    expect(boardSource).toMatch(/clearTimeout\(timer\)/);
    expect(boardSource).toContain('onInspectMember(targetMember)');
  });

  it('TeamMemberSessionView：展示返回栏、子会话时间线入口、审批与实时订阅通道', () => {
    const html = renderToString(
      <TeamMemberSessionView
        member={YAN}
        displayState="working"
        memberUsage={makeUsage(YAN, 1200)}
        approvals={[]}
        onRefreshApprovals={() => undefined}
        onBack={() => undefined}
        onStopMember={() => undefined}
      />,
    ).replace(/<!-- -->/g, '');
    expect(html).toContain('返回成员');
    expect(html).toContain('小研');
    expect(html).toContain('停下');
    expect(memberSessionSource).toContain('bridge.getSession(member.sessionId)');
    expect(memberSessionSource).toContain('onSessionEvent');
    expect(memberSessionSource).toContain('bridge.subscribe');
    expect(memberSessionSource).toContain("t('team.retry'");
  });

  it('G2 3 态停续控制：workingCount>0 显红框停下，working=0&&stopped>0 显继续，皆 0 隐藏，且接入 teamResumeAll', async () => {
    const waitingMember = makeMember({ name: '小研', state: 'waiting' });
    const stoppedMember = makeMember({ name: '小码', state: 'stopped' });
    const workingMember = makeMember({ name: '小审', state: 'working' });

    expect(resolveTeamStopResumeState([COORDINATOR, workingMember, stoppedMember])).toEqual({
      action: 'stop',
      workingCount: 1,
      stoppedCount: 1,
    });
    expect(resolveTeamStopResumeState([COORDINATOR, waitingMember, stoppedMember])).toEqual({
      action: 'resume',
      workingCount: 0,
      stoppedCount: 1,
    });
    expect(resolveTeamStopResumeState([COORDINATOR, waitingMember])).toEqual({
      action: 'hidden',
      workingCount: 0,
      stoppedCount: 0,
    });

    const makeSnapForMembers = (members: TeamMember[]): TeamSnapshot => {
      const snap = readySnapshot();
      return {
        ...snap,
        status: {
          ...snap.status!,
          members,
        },
      };
    };

    // 状态 1：workingCount > 0 → 看板显「全部停下」、胶囊卡显「停下」
    const workingSnap = makeSnapForMembers([COORDINATOR, workingMember, waitingMember]);
    const boardWorkingHtml = renderToString(
      <TeamBoardView
        sessionId="sess_main"
        snapshot={workingSnap}
        modelOptions={[]}
        permissionMode="full"
      />,
    ).replace(/<!-- -->/g, '');
    expect(boardWorkingHtml).toContain('全部停下');
    expect(boardWorkingHtml).not.toContain('>继续<');
    expect(boardWorkingHtml).toContain(TEAM_PERMISSION_MODE_BADGES.full.label);

    const cardWorkingHtml = renderToString(
      <TeamCard
        team={workingSnap.team!}
        status={workingSnap.status}
        messages={workingSnap.messages}
        busy={null}
        onStopAll={() => undefined}
        onResumeAll={() => undefined}
        permissionMode="full"
      />,
    ).replace(/<!-- -->/g, '');
    expect(cardWorkingHtml).toContain('>停下<');
    expect(cardWorkingHtml).not.toContain('>继续<');
    expect(cardWorkingHtml).toContain(TEAM_PERMISSION_MODE_BADGES.full.label);

    // 状态 2：workingCount === 0 && stoppedCount > 0 → 看板与胶囊卡均显「继续」，不显停下
    const stoppedSnap = makeSnapForMembers([COORDINATOR, stoppedMember, waitingMember]);
    const boardStoppedHtml = renderToString(
      <TeamBoardView
        sessionId="sess_main"
        snapshot={stoppedSnap}
        modelOptions={[]}
        permissionMode="ask"
      />,
    ).replace(/<!-- -->/g, '');
    expect(boardStoppedHtml).toContain('>继续<');
    expect(boardStoppedHtml).not.toContain('全部停下');
    expect(boardStoppedHtml).toContain(TEAM_PERMISSION_MODE_BADGES.ask.label);

    const cardStoppedHtml = renderToString(
      <TeamCard
        team={stoppedSnap.team!}
        status={stoppedSnap.status}
        messages={stoppedSnap.messages}
        busy={null}
        onStopAll={() => undefined}
        onResumeAll={() => undefined}
        permissionMode="ask"
      />,
    ).replace(/<!-- -->/g, '');
    expect(cardStoppedHtml).toContain('>继续<');
    expect(cardStoppedHtml).not.toContain('>停下<');
    expect(cardStoppedHtml).toContain(TEAM_PERMISSION_MODE_BADGES.ask.label);

    // 状态 3：workingCount === 0 && stoppedCount === 0 → 隐藏停续按钮
    const idleSnap = makeSnapForMembers([COORDINATOR, waitingMember]);
    const boardIdleHtml = renderToString(
      <TeamBoardView sessionId="sess_main" snapshot={idleSnap} modelOptions={[]} />,
    ).replace(/<!-- -->/g, '');
    expect(boardIdleHtml).not.toContain('全部停下');
    expect(boardIdleHtml).not.toContain('>继续<');

    const cardIdleHtml = renderToString(
      <TeamCard
        team={idleSnap.team!}
        status={idleSnap.status}
        messages={idleSnap.messages}
        busy={null}
        onStopAll={() => undefined}
        onResumeAll={() => undefined}
      />,
    ).replace(/<!-- -->/g, '');
    expect(cardIdleHtml).not.toContain('>停下<');
    expect(cardIdleHtml).not.toContain('>继续<');

    // store 层 resumeTeamAll 调用 bridge.teamResumeAll(teamId)
    let resumedTeamId: string | null = null;
    const resumeRes = await withMockHostBridge(
      {
        teamResumeAll: async (teamId: string) => {
          resumedTeamId = teamId;
          return { resumed: 2 };
        },
      },
      () => resumeTeamAll('sess_main', 'team_1'),
    );
    expect(resumedTeamId).toBe('team_1');
    expect(resumeRes.ok).toBe(true);
    expect(resumeRes.message).toContain('2');
  });

  it('P2 修复：TeamMemberSessionView 审批提示 4 秒自动消退+可手动关闭，NewSessionView 目录胶囊带可访问标签', () => {
    expect(memberSessionSource).toContain('4000');
    expect(memberSessionSource).toMatch(/clearTimeout\(timer\)/);
    expect(memberSessionSource).toContain("t('team.closeNotice'");
    expect(memberSessionSource).toContain('setApprovalNotice(null)');

    const newSessionHtml = renderToString(
      <NewSessionView
        leftCollapsed={false}
        onExpandLeft={() => undefined}
        projects={[]}
        selectedProjectId={null}
        onSelectProject={() => undefined}
        draft=""
        onDraftChange={() => undefined}
        onCreateAndSend={async () => undefined}
        permissionMode="full"
        onPermissionModeChange={() => undefined}
        workMode="chat"
        onWorkModeChange={() => undefined}
        providers={[]}
        modelMetadata={[]}
        selectedProviderId={null}
        selectedModelId={null}
        onSelectModel={() => undefined}
        reasoningEffort={null}
        onReasoningEffortChange={() => undefined}
        reasoningSliderEffect="minimal"
        reducedMotion={false}
        onOpenProviderSettings={() => undefined}
        error={null}
        onDismissError={() => undefined}
      />,
    ).replace(/<!-- -->/g, '');
    expect(newSessionHtml).toContain('aria-label="选择工作目录"');
    expect(newSessionHtml).toContain('极速');
  });

  it('闭环 B 回归：approvalRiskRank 对 crossWorkspace(80) 与 memory_mutation(75) 正确赋权排序', () => {
    const makeReq = (actionType: string, isProtectedPath = false) =>
      ({
        isProtectedPath,
        isCrossWorkspace: false,
        action: { actionType },
      }) as unknown as Parameters<typeof approvalRiskRank>[0];

    expect(approvalRiskRank(makeReq('crossWorkspace'))).toBe(80);
    expect(approvalRiskRank(makeReq('memory_mutation'))).toBe(75);
    expect(approvalRiskRank(makeReq('crossWorkspace'))).toBeGreaterThan(
      approvalRiskRank(makeReq('exec')),
    );
    expect(approvalRiskRank(makeReq('memory_mutation'))).toBeGreaterThan(
      approvalRiskRank(makeReq('exec')),
    );
    expect(approvalRiskRank(makeReq('read', true))).toBeGreaterThan(
      approvalRiskRank(makeReq('crossWorkspace')),
    );
  });

  it('F3 回归：SubagentPromoteDraftCard 支持空英文标识自动兜底、纯中文文案、多行职责与两态分段控件', () => {
    const emptySlugDraft: SubagentPromoteDraft = {
      runId: 'run-f3-1',
      slug: '   ',
      name: '前端审查专员',
      description: '负责检查组件样式与无障碍属性\n确保主题变量一致',
      systemPrompt: '第一行指令\n第二行指令',
      scope: 'project',
      enableWrite: false,
      enableMcp: false,
      autoMatch: true,
      relationMode: 'independent',
    };

    // 留空 slug 不再阻断保存，normalizePromoteDraft 自动生成安全标识
    expect(validatePromoteDraft(emptySlugDraft)).toBeNull();
    const normalized = normalizePromoteDraft(emptySlugDraft);
    expect(normalized.slug).toMatch(/^[a-z0-9-]+$/);
    expect(normalized.slug.length).toBeGreaterThan(0);

    const html = renderToString(
      <SubagentPromoteDraftCard
        runId="run-f3-1"
        initialDraft={emptySlugDraft}
        onCancel={() => undefined}
      />,
    ).replace(/<!-- -->/g, '');

    expect(html).toContain('<textarea');
    expect(html).toContain('角色指令');
    expect(html).toContain('高级设置');
    expect(html).toContain('只读');
    expect(html).toContain('可写文件');
    expect(html).toContain('自动匹配');
    expect(html).toContain('仅 @ 调用');
    // 禁裸英文开发术语
    expect(html.toLowerCase()).not.toContain('slug');
    expect(html.toLowerCase()).not.toContain('system prompt');
  });

  it('F7 回归：QuestionCard 选项使用高对比语义底色与边框（告别浅色灰压灰）', () => {
    const req: UserQuestionRequest = {
      id: 'q-req-1',
      sessionId: 'sess_main',
      turnId: 'turn-1',
      callId: 'call-1',
      createdAt: nowIso,
      expiresAt: nowIso,
      questions: [
        {
          question: '请选择部署方式',
          header: '发布',
          multiSelect: false,
          options: [
            { label: '本地打包', description: '生成离线安装包' },
            { label: '增量热更', description: '仅更新渲染层资源' },
          ],
        },
      ],
    };

    const html = renderToString(
      <QuestionCard request={req} onRespond={async () => undefined} />,
    ).replace(/<!-- -->/g, '');

    expect(html).toContain('bg-[var(--bg-island)]');
    expect(html).toContain('border-[var(--border-strong)]');
    expect(html).toContain('本地打包');
    expect(html).toContain('增量热更');
  });

  it('F8 回归：TeamCard 头部拆为两行，长标题不被右侧人数与 tokens 统计挤成单字', () => {
    const snap = readySnapshot();
    const longTitleTeam = makeTeam({ title: '日常双人审查组' });
    const html = renderToString(
      <TeamCard
        team={longTitleTeam}
        status={snap.status}
        messages={snap.messages}
        busy={null}
        permissionMode="full"
      />,
    ).replace(/<!-- -->/g, '');

    expect(html).toContain('data-team-card-header="title-row"');
    expect(html).toContain('data-team-card-header="stats-row"');
    expect(html).toContain('日常双人审查组');
    expect(html).toContain('tokens');
  });

  it('F10 回归：orderMemberSessionMessages 按 turnId 重排为 user -> tool(升序) -> assistant -> system，ToolCallRow 摘要与格式化 JSON 保留全字段', () => {
    const mkMsg = (
      id: string,
      role: Message['role'],
      turnId: string,
      createdAt: string,
      seq: number,
      content = '内容',
    ): Message => ({
      id,
      sessionId: 'sess_member',
      turnId,
      seq,
      role,
      content,
      reasoning: null,
      reasoningVisible: false,
      toolCallId: role === 'tool' ? `call_${id}` : null,
      toolName: role === 'tool' ? 'run_command' : null,
      status: 'completed',
      createdAt,
      updatedAt: createdAt,
    });

    // 模拟旧逻辑倒挂：assistant 先落盘或 seq 在前，tool 在后
    const raw: Message[] = [
      mkMsg('m_sys', 'system', 't1', '2026-11-23T01:00:05.000Z', 4),
      mkMsg('m_asst', 'assistant', 't1', '2026-11-23T01:00:01.000Z', 1),
      mkMsg('m_tool_late', 'tool', 't1', '2026-11-23T01:00:03.000Z', 3),
      mkMsg('m_tool_early', 'tool', 't1', '2026-11-23T01:00:02.000Z', 2),
      mkMsg('m_user', 'user', 't1', '2026-11-23T01:00:00.000Z', 0),
    ];

    const ordered = orderMemberSessionMessages(raw);
    expect(ordered.map((m) => m.id)).toEqual([
      'm_user',
      'm_tool_early',
      'm_tool_late',
      'm_asst',
      'm_sys',
    ]);

    const toolJson = JSON.stringify({
      ok: true,
      input: { command: 'npx vitest run', cwd: 'C:/workspace/mile90' },
      output: { passed: 12, failed: 0 },
    });
    expect(formatToolInputSummary(toolJson)).toBe('npx vitest run');

    const formatted = formatToolDetailContent(toolJson);
    expect(formatted).toContain('\n  "ok": true');
    expect(formatted).toContain('"cwd": "C:/workspace/mile90"');
    expect(formatted).toContain('"passed": 12');
    expect(JSON.parse(formatted)).toEqual(JSON.parse(toolJson));
  });
});
