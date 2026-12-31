import { t, translate, type TranslationKey } from '@shared/i18n/index.js';
import type {
  BoardMessage,
  MemberUsage,
  PermissionMode,
  Team,
  TeamChannel,
  TeamMember,
  TeamMemberRole,
  TeamMemberState,
  TeamStatus,
  TeamView,
  TeamWorkspaceMode,
} from '@shared/contracts';
import type React from 'react';
import { AUTOMATIC_TEAM_TITLE, TEAM_VIEW_MAX_BYTES } from '@shared/contracts';

/**
 * 团队看板的**纯视图模型**（不含 React、不碰 DOM）。
 *
 * 为什么单独一层：六态徽章、胶囊徽章串、关系图与叙述者摘要都是「同一份事实、多种呈现」，
 * 一旦散在各个组件里各算一遍，最典型的漂移就是「抽屉里说 3 人干活、胶囊里说 2 人」。
 * 这里集中算一次，组件只负责画；回归测试也直接钉这一层，不用起浏览器。
 */

// ---------------------------------------------------------------- 角色与状态

/**
 * 界面八态（成员在界面上被看见的样子）。
 *
 * 与库里的 `TeamMemberState`（waiting/working/stopped/killed）**不是一一对应**：
 * 库里只存四个耐久状态，界面要区分「在等谁」「刚干完」「失败了」这些**当下**的事，
 * 这些信号从留言板里读出来，不落库（计划书口径：界面态由 UI 依据运行事件派生）。
 */
export type TeamDisplayState =
  | 'working'
  | 'needs-you'
  | 'waiting-peer'
  | 'parked'
  | 'done'
  | 'stopped'
  | 'failed'
  | 'archived'
  /** 协调员没在跑：既不是「睡下」也不是「停」，只是用户自己没动。 */
  | 'idle';

export const TEAM_STATE_LABELS: Record<TeamDisplayState, string> = {
  get working() { return t('team.stateWorking'); },
  get 'needs-you'() { return t('team.stateNeedsYou'); },
  get 'waiting-peer'() { return t('team.stateWaitingPeer'); },
  get parked() { return t('team.stateParked'); },
  get done() { return t('team.stateDone'); },
  get stopped() { return t('team.stateStopped'); },
  get failed() { return t('team.stateFailed'); },
  get archived() { return t('team.stateArchived'); },
  get idle() { return t('team.idle'); },
};

/**
 * 徽章紧迫度：数字越大越该被用户先看到。
 *
 * 胶囊上的状态点取**全队最紧急态**——用户扫一眼就该知道「有没有事等我」，
 * 而不是看最后动过的那个人。顺序即产品判断：等你拍板 > 出错 > 干活 > 等队友 > 交付 > 睡下 > 停下 > 待命。
 */
const STATE_URGENCY: Record<TeamDisplayState, number> = {
  'needs-you': 80,
  failed: 70,
  working: 60,
  'waiting-peer': 50,
  done: 40,
  parked: 30,
  stopped: 20,
  idle: 10,
  archived: 0,
};

export const TEAM_ROLE_LABELS: Record<TeamMemberRole, string> = {
  get coordinator() { return t('team.roleCoordinator'); },
  get executor() { return t('team.roleExecutor'); },
  get verifier() { return t('team.roleVerifier'); },
  get narrator() { return t('team.roleNarrator'); },
  get monitor() { return t('team.monitor'); },
};

/**
 * 成员在界面上的名字。
 *
 * 协调员的花名册名在内核里是固定的 `'coordinator'`（@mention 寻址用），
 * 直接渲染会让用户看到一个英文 id。展示层统一翻成「协调员」，
 * 而 @ 寻址、过滤、发帖仍然用真实名——两件事不能混。
 */
export function memberDisplayName(member: {
  name: string;
  role: TeamMemberRole;
}): string {
  if (member.role === 'coordinator') return t('team.coordinator');
  if (member.role === 'narrator' && ['narrator', translate('zh-CN', 'team.narrator')].includes(member.name)) {
    return t('team.narrator');
  }
  if (member.role === 'monitor' && ['monitor', translate('zh-CN', 'team.monitor')].includes(member.name)) {
    return t('team.monitor');
  }
  return member.name;
}

// 已保存的默认队名和空表单提交用同一个值。
export const DEFAULT_TEAM_TITLE = translate('zh-CN', 'team.team');

export function teamDisplayTitle(title: string | undefined): string {
  if (title === AUTOMATIC_TEAM_TITLE) return t('chat.collaborationAutomaticTitle');
  if (title === undefined || title === DEFAULT_TEAM_TITLE) return t('team.team');
  return title;
}

/**
 * 角色语义色：蓝=协调 / 绿=执行 / 黄=复核 / 灰=叙述与监哨。
 *
 * 只取既有令牌，不写 hex（Design.md §3：新增语义先立令牌，不得在组件写死颜色）。
 * 颜色只辅助识别，角色词与浮卡文字才是主信号。
 */
export const TEAM_ROLE_TONE: Record<TeamMemberRole, string> = {
  coordinator: 'var(--status-readonly)',
  executor: 'var(--status-success)',
  verifier: 'var(--status-ask)',
  narrator: 'var(--text-muted)',
  monitor: 'var(--text-muted)',
};

/** 徽章三档尺寸（既定裁决：18 / 26 / 30）。 */
export const TEAM_BADGE_SIZES = {
  /** 胶囊内徽章串。 */
  capsule: 18,
  /** 成员抽屉花名册与浮层团队卡。 */
  row: 26,
  /** 看板头部与摘要卡。 */
  large: 30,
} as const;

export const TEAM_CAPSULE_WIDTH = { wide: 300, narrow: 240 } as const;
/** 容器口径阈值：低于它就回退 240px 并把徽章串缩成计数徽。 */
export const TEAM_NARROW_CONTAINER_PX = 480;
/** 自动档下浮层升级为右侧常驻面板的容器宽度阈值。 */
export const TEAM_DOCK_MIN_CONTAINER_PX = 1280;

export type TeamDisplayMode = 'auto' | 'expanded' | 'collapsed';

/**
 * 三档显示模式的**纯判定**（App 与测试共用同一份，防止两处各写一套漂移）。
 *
 * - 自动档：容器宽度 ≥1280px 才升级常驻面板（量的是 workspace-canvas 整容器，
 *   含左栏；与胶囊「按所在容器」同源，不看视口）；
 * - 始终展开：无条件升级（用户明确要求常驻）；
 * - 始终收起：永不升级（回胶囊）。
 */
export function resolveTeamDocked(mode: TeamDisplayMode, containerWidth: number): boolean {
  if (mode === 'expanded') return true;
  if (mode === 'collapsed') return false;
  return containerWidth >= TEAM_DOCK_MIN_CONTAINER_PX;
}

/**
 * 常驻面板是否真的出现：三档判定之外还要过四道现实闸。
 * 全屏工作台时不出现（仪表让位给全屏内容）；没队/未就绪时不出现（不画空面板）。
 */
export function resolveTeamDockVisible(input: {
  mode: TeamDisplayMode;
  containerWidth: number;
  workbenchFullscreen: boolean;
  hasTeam: boolean;
  ready: boolean;
}): boolean {
  return (
    resolveTeamDocked(input.mode, input.containerWidth) &&
    !input.workbenchFullscreen &&
    input.hasTeam &&
    input.ready
  );
}

export const TEAM_DISPLAY_MODE_LABELS: Record<TeamDisplayMode, string> = {
  get auto() { return t('team.displayAuto'); },
  get expanded() { return t('team.displayExpanded'); },
  get collapsed() { return t('team.displayCollapsed'); },
};

const DISPLAY_MODES: readonly TeamDisplayMode[] = ['auto', 'expanded', 'collapsed'];

/**
 * 危险操作的按键样式：**红色描边 + 方块停止图标**，不用实心红底。
 *
 * 为什么不用 `danger` 变体（实心 `--status-danger` 底 + 白字）：深色主题下
 * `--status-danger` 是亮红 #f87171，白字压上去实测对比只有 2.77:1（真机审计量到的），
 * 达不到正文 4.5:1。红描边 + 亮红文字在深色底上 6:1 以上，浅色底同样成立。
 * 这条也是既定裁决原文：「危险操作（全部停下/单人停）红色描边 + 方块停止图标」。
 *
 * 用内联 style 而不是 Tailwind 类：Button 的变体类与追加类争同一批属性，
 * 最终谁赢取决于样式表顺序而非类名顺序，结果不可预测——这里必须确定。
 */
export const TEAM_DANGER_BUTTON_STYLE: React.CSSProperties = {
  background: 'transparent',
  color: 'var(--status-danger)',
  borderColor: 'color-mix(in srgb, var(--status-danger) 38%, transparent)',
};

export function isTeamDisplayMode(value: unknown): value is TeamDisplayMode {
  return typeof value === 'string' && (DISPLAY_MODES as readonly string[]).includes(value);
}

export function normalizeTeamDisplayMode(value: unknown): TeamDisplayMode {
  return isTeamDisplayMode(value) ? value : 'auto';
}

/** 系统成员：不占用户编制、在抽屉里单独成区。 */
export function isSystemMemberRole(role: TeamMemberRole): boolean {
  return role === 'narrator' || role === 'monitor';
}

export function formatWorkspaceMode(mode: TeamWorkspaceMode): string {
  switch (mode) {
    case 'share':
      return t('team.workspaceSharedCopy');
    case 'branch':
      return t('team.workspaceSeparateCopy');
    default:
      return t('team.workspaceShared');
  }
}

/** 团队顶栏与胶囊共用的权限模式徽标映射。 */
export const TEAM_PERMISSION_MODE_BADGES: Record<
  PermissionMode,
  { label: string; dotClass: string }
> = {
  full: { get label() { return t('team.permissionFull'); }, dotClass: 'bg-[var(--status-danger)]' },
  autoEdit: { get label() { return t('team.permissionAutoEdit'); }, dotClass: 'bg-[var(--status-auto)]' },
  smart: { get label() { return t('team.permissionSmart'); }, dotClass: 'bg-[var(--status-readonly)]' },
  ask: { get label() { return t('team.permissionAsk'); }, dotClass: 'bg-[var(--status-ask)]' },
  readOnly: { get label() { return t('team.permissionReadOnly'); }, dotClass: 'bg-[var(--text-muted)]' },
};

export type TeamStopResumeAction = 'stop' | 'resume' | 'hidden';

/** 团队 3 态停续判定（排除协调员与已归档成员）。 */
export function resolveTeamStopResumeState(members: readonly TeamMember[]): {
  action: TeamStopResumeAction;
  workingCount: number;
  stoppedCount: number;
} {
  let workingCount = 0;
  let stoppedCount = 0;
  for (const member of members) {
    if (member.role === 'coordinator' || member.state === 'killed') continue;
    if (member.state === 'working') workingCount += 1;
    else if (member.state === 'stopped') stoppedCount += 1;
  }
  const action: TeamStopResumeAction =
    workingCount > 0 ? 'stop' : stoppedCount > 0 ? 'resume' : 'hidden';
  return { action, workingCount, stoppedCount };
}

// ---------------------------------------------------------------- 六态派生

/** 派生所需的上下文：留言板窗口 + 真实待决审批成员集合。 */
export interface MemberStateContext {
  /** 留言窗口（已按 seq 升序）。 */
  messages: readonly BoardMessage[];
  /** 当前正卡在待决审批上的成员 id 集合。 */
  pendingApprovalMemberIds?: ReadonlySet<string>;
}

const COORDINATOR_ASK_NAMES = new Set(['coordinator', 'user', 'all']);

const EXPLICIT_QUESTION_CUE_RE =
  /(?:^|[^\w/=&])[？?](?:\s|$)|[？?]\s*$|需要你(?:拍板|定|确认|决定|选择)|需要拍板|请你?(?:拍板|定夺|裁决|确认|指示|决定)|请问|请示|待你(?:拍板|确认|决定)|等你(?:拍板|确认|回复)|ask_user_question|拍板/;

function isExplicitUserQuestion(message: BoardMessage): boolean {
  if (/\[done\]/i.test(message.text)) return false;
  if (message.kind === 'dm' && (message.dmTo === 'coordinator' || message.dmTo === 'user')) {
    return true;
  }
  if (!message.mentions.some((mention) => COORDINATOR_ASK_NAMES.has(mention))) {
    return false;
  }
  return EXPLICIT_QUESTION_CUE_RE.test(message.text);
}

function isCoordinatorSender(sender: string): boolean {
  return sender === 'coordinator' || sender === 'user';
}

/**
 * 最近一条「点名了该成员」的留言 seq（没有则 0）。
 *
 * 用途只有一个：判断「它被叫醒之后有没有交活」。`mentionTargetsName` 的内核口径
 * 在这里只做展示用途的近似——批量成员 `名-1` 也认 `@名`，不能把批量成员看漏。
 */
function lastWakeSeq(messages: readonly BoardMessage[], name: string): number {
  let last = 0;
  for (const message of messages) {
    if (message.sender === name) continue;
    const hit = message.mentions.some(
      (mention) => mention === name || mention === 'all' || name.startsWith(`${mention}-`),
    );
    const direct = message.dmTo === name;
    if (hit || direct) last = Math.max(last, message.seq);
  }
  return last;
}

function lastOwnPost(messages: readonly BoardMessage[], name: string): BoardMessage | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    // dm 也是「我说出去的话」：模型给用户发的私聊同样在等回应，
    // 只认 kind==='post' 会把这类求助看漏（用户就看不到「等你拍板」）。
    if (message && message.sender === name && message.kind !== 'system') return message;
  }
  return null;
}

/** 最近一条点名该成员的系统行里是否写了「失败」——内核唤醒失败就是这样留痕的。 */
function lastSystemRowFailed(messages: readonly BoardMessage[], name: string): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (!message || message.kind !== 'system') continue;
    if (!message.text.includes(`「${name}」`)) continue;
    return message.text.includes('失败');
  }
  return false;
}

/**
 * 成员此刻该被画成什么样。
 *
 * 判定顺序（权威耐久状态优先，绝不被历史发帖反客为主）：
 * 1. `killed` → **已归档**；
 * 2. 协调员 → `working` / **待命**；
 * 3. 真实待决审批（`pendingApprovalMemberIds`）→ **等你拍板**；
 * 4. `working` → **干活中**；
 * 5. `stopped` → 有失败留痕则 **出错**，否则 **已停下**（绝不被历史发帖覆盖）；
 * 6. `waiting`：
 *    - 明确的未应答用户提问 → **等你拍板**；
 *    - 未应答的队友 `@` → **等队友**；
 *    - 正常 `@coordinator` 交付或唤醒后交过活 → **已交付**；
 *    - 否则 → **睡下**。
 */
export function deriveMemberDisplayState(
  member: Pick<TeamMember, 'name' | 'role' | 'state'> & { id?: string },
  context: MemberStateContext,
): TeamDisplayState {
  if (member.state === 'killed') return 'archived';
  if (member.role === 'coordinator') {
    return member.state === 'working' ? 'working' : 'idle';
  }
  const messages = context.messages;

  if (member.id && context.pendingApprovalMemberIds?.has(member.id)) {
    return 'needs-you';
  }
  if (member.state === 'working') return 'working';
  if (member.state === 'stopped') {
    return lastSystemRowFailed(messages, member.name) ? 'failed' : 'stopped';
  }

  const own = lastOwnPost(messages, member.name);
  if (own) {
    if (isExplicitUserQuestion(own)) {
      // 协调员之后在板上说过话（点名它或 @all）就算已被接住，不再挂「等你拍板」。
      const answered = messages.some(
        (message) =>
          message.seq > own.seq &&
          isCoordinatorSender(message.sender) &&
          (message.mentions.length === 0 ||
            message.mentions.includes(member.name) ||
            message.mentions.includes('all')),
      );
      if (!answered) return 'needs-you';
    } else if (
      own.mentions.length > 0 &&
      own.mentions.some(
        (mention) => mention !== member.name && !COORDINATOR_ASK_NAMES.has(mention),
      )
    ) {
      const answeredByPeer = messages.some(
        (message) =>
          message.seq > own.seq &&
          message.sender !== member.name &&
          (message.mentions.includes(member.name) || message.mentions.includes('all')),
      );
      if (!answeredByPeer) return 'waiting-peer';
    }
  }

  // waiting：交过活（含正常 @coordinator 交付工作帖）就算「已交付」，没交过就是「睡下待唤醒」。
  if (own && own.seq > lastWakeSeq(messages, member.name)) return 'done';
  return 'parked';
}

/** 单人展示态 → 紧迫度。 */
export function stateUrgency(state: TeamDisplayState): number {
  return STATE_URGENCY[state] ?? 0;
}

/**
 * 全队最紧急态；空队（或只有已归档）返回 null，胶囊不画状态点。
 *
 * 传 `messages` 时按六态算（能分辨「等你拍板」）；不传时退化为耐久状态，
 * 用于「团队卡还没读到留言」的瞬时态——宁可少报一个「等你拍板」，也不编造。
 *
 * **系统成员（叙述者/监哨）不参与**：它们不占编制，自己睡下或巡检不代表用户在等什么；
 * 把它们算进来只会让状态点长期挂在「干活中」上，把真正的信号淹掉。
 */
export function mostUrgentState(
  members: readonly TeamMember[],
  messages?: readonly BoardMessage[],
  pendingApprovalMemberIds?: ReadonlySet<string>,
): TeamDisplayState | null {
  let best: TeamDisplayState | null = null;
  for (const member of members) {
    if (member.state === 'killed' || isSystemMemberRole(member.role)) continue;
    // 正卡在审批上的成员一律按「等你拍板」算（P0-2）：库里它可能还是 working，
    // 但真正在等的是用户的那一次批准——不把它顶到最紧急，用户就看不见。
    const state =
      messages === undefined
        ? pendingApprovalMemberIds?.has(member.id)
          ? 'needs-you'
          : durableDisplayState(member.state)
        : deriveMemberDisplayState(member, { messages, pendingApprovalMemberIds });
    if (best === null || stateUrgency(state) > stateUrgency(best)) best = state;
  }
  return best;
}

/** 耐久状态 → 界面态（没有留言窗口时的退化口径）。 */
function durableDisplayState(state: TeamMemberState): TeamDisplayState {
  switch (state) {
    case 'working':
      return 'working';
    case 'waiting':
      return 'parked';
    case 'stopped':
      return 'stopped';
    case 'killed':
      return 'archived';
    default:
      return 'idle';
  }
}

// ---------------------------------------------------------------- 胶囊

export interface CapsuleBadge {
  memberId: string;
  name: string;
  role: TeamMemberRole;
  state: TeamDisplayState;
}

export interface CapsulePlan {
  /** 要画出来的徽章（最多 maxBadges）。 */
  badges: CapsuleBadge[];
  /** 溢出的成员数；null = 没溢出。 */
  overflow: number | null;
  /** 计数徽文案（窄容器用，形如 `4·2`：总人数·干活人数）。 */
  countChip: string;
  /** 是否窄容器（决定徽章串是否缩成计数徽）。 */
  narrow: boolean;
  /** 是否还该画 diff 段（截断优先级第一档：diff 先让位）。 */
  showDiff: boolean;
  /** 容器宽度上限（px）。 */
  maxWidth: number;
}

/**
 * 胶囊徽章串的裁剪方案（既定裁决：**截断优先级 diff → 徽章 → 摘要**）。
 *
 * 为什么把「缩成计数徽」放在摘要之前：摘要说的是「正在推进什么」，是用户唯一
 * 不可替代的信息；徽章只是一排「谁在」。空间不够时先牺牲可被文案替代的那一层。
 */
export function planCapsule(input: {
  members: readonly TeamMember[];
  messages: readonly BoardMessage[];
  containerWidth: number;
  hasDiff: boolean;
  maxBadges?: number;
  allowNarrowCollapse?: boolean;
  pendingApprovalMemberIds?: ReadonlySet<string>;
}): CapsulePlan {
  const maxBadges = input.maxBadges ?? 3;
  const allowNarrowCollapse = input.allowNarrowCollapse ?? true;
  const narrow = allowNarrowCollapse && input.containerWidth < TEAM_NARROW_CONTAINER_PX;
  // 系统成员（叙述者/监哨）不进徽章串：它们不占编制，画成「队友」会让人以为队里多两个人。
  const visible = input.members.filter(
    (member) => member.state !== 'killed' && !isSystemMemberRole(member.role),
  );
  const ordered = [...visible].sort(
    (a, b) => stateUrgency(deriveMemberDisplayState(b, input)) -
      stateUrgency(deriveMemberDisplayState(a, input)),
  );
  const badges: CapsuleBadge[] = ordered.slice(0, narrow ? 0 : maxBadges).map((member) => ({
    memberId: member.id,
    name: member.name,
    role: member.role,
    state: deriveMemberDisplayState(member, input),
  }));
  const shown = narrow ? 0 : badges.length;
  const overflow = visible.length > shown ? visible.length - shown : null;
  const working = visible.filter(
    (member) => deriveMemberDisplayState(member, input) === 'working',
  ).length;
  return {
    badges,
    overflow,
    countChip: `${visible.length}·${working}`,
    narrow,
    showDiff: !narrow && input.hasDiff,
    maxWidth: narrow ? TEAM_CAPSULE_WIDTH.narrow : TEAM_CAPSULE_WIDTH.wide,
  };
}

// ---------------------------------------------------------------- 留言板

/** 频道条上的一项：`全部` + 真实频道 + 私聊。 */
export interface ChannelTab {
  key: string;
  label: string;
  /** null = 全部（不按频道过滤）。 */
  channel: string | null;
  /** 'dm' = 只看私聊。 */
  dmOnly: boolean;
}

export function buildChannelTabs(channels: readonly TeamChannel[]): ChannelTab[] {
  const tabs: ChannelTab[] = [{ key: '__all__', label: t('team.allChannels'), channel: null, dmOnly: false }];
  for (const channel of channels) {
    tabs.push({
      key: `ch:${channel.name}`,
      label: `#${channel.name}`,
      channel: channel.name,
      dmOnly: false,
    });
  }
  tabs.push({ key: '__dm__', label: t('team.directMessages'), channel: null, dmOnly: true });
  return tabs;
}

export interface FeedFilter {
  tab: ChannelTab;
  search: string;
  /** 按发帖人过滤；null = 不限。 */
  sender: string | null;
  /** 只看提到我的（= 用户/协调员）。 */
  onlyMentionsMe?: boolean;
}

export function filterMessages(
  messages: readonly BoardMessage[],
  filter: FeedFilter,
): BoardMessage[] {
  const needle = filter.search.trim().toLowerCase();
  return messages.filter((message) => {
    if (filter.tab.dmOnly) {
      if (message.kind !== 'dm') return false;
    } else if (filter.tab.channel !== null && message.channel !== filter.tab.channel) {
      return false;
    }
    if (filter.sender !== null && message.sender !== filter.sender) return false;
    if (
      filter.onlyMentionsMe === true &&
      !message.mentions.some((mention) => mention === 'coordinator' || mention === 'user')
    ) {
      return false;
    }
    if (needle.length > 0) {
      const haystack = `${message.sender}\n${message.text}`.toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  });
}

/**
 * 未读数：seq 大于「我上次读到」的留言条数。
 *
 * 三条排除，都是为了「未读」这个词别骗人：
 * - 自己的（协调员/用户发的）不算；
 * - 系统行不算——「某成员已睡下」是台账不是消息，把它算成未读会让角标永远挂着一个数字；
 * - 已归档成员的旧留言照常计入（那是历史，用户确实还没读）。
 */
export function countUnread(
  messages: readonly BoardMessage[],
  lastReadSeq: number,
): number {
  return messages.filter(
    (message) =>
      message.seq > lastReadSeq &&
      message.kind !== 'system' &&
      message.sender !== 'coordinator' &&
      message.sender !== 'user',
  ).length;
}

/** 团队卡的计数文案：`4 人 · 2 干活`（含协调员，与用量同口径；不含系统成员）。 */
export function teamCountsLabel(
  members: readonly TeamMember[],
  messages: readonly BoardMessage[],
): string {
  const visible = members.filter(
    (member) => member.state !== 'killed' && !isSystemMemberRole(member.role),
  );
  const working = visible.filter(
    (member) => deriveMemberDisplayState(member, { messages }) === 'working',
  ).length;
  return t('team.teamCounts', { members: visible.length, working });
}

// ---------------------------------------------------------------- 关系图

export interface MentionEdge {
  from: string;
  to: string;
  count: number;
  /** 'all' = 由 @all 展开出来的广播边（画虚线）。 */
  kind: 'mention' | 'all';
  /** 最早/最晚发生在哪条留言（回放按 seq 裁剪边）。 */
  firstSeq: number;
  lastSeq: number;
}

export interface MentionNode {
  name: string;
  role: TeamMemberRole;
  state: TeamDisplayState;
  /** 是否活跃过（没有发言也没有被点的成员默认不活跃，可被「隐藏不活跃」收起）。 */
  active: boolean;
}

export interface MentionGraph {
  nodes: MentionNode[];
  edges: MentionEdge[];
  minSeq: number;
  maxSeq: number;
}

/**
 * 静态 @mention 关系图：谁叫过谁、叫了几次。
 *
 * `@all` 展开成「发帖人 → 每个其他成员」的虚线边，并且**只记一条广播事实**：
 * 把 all 累加到每一条实边上会让线宽失真（一次 @all 就看起来像叫了每个人很多次）。
 */
export function buildMentionGraph(
  members: readonly TeamMember[],
  messages: readonly BoardMessage[],
): MentionGraph {
  const visible = members.filter((member) => member.state !== 'killed');
  const names = new Set(visible.map((member) => member.name));
  const active = new Set<string>();
  const edgeMap = new Map<string, MentionEdge>();
  let minSeq = Number.POSITIVE_INFINITY;
  let maxSeq = 0;

  /**
   * 落一条边。
   *
   * `@all` 走**单独的边键**（`kind='all'`），绝不与实边合并计数：
   * 一次 @all 若加到每条实边上，图上线宽会莫名其妙变粗，用户会以为「叫了那个人很多次」。
   */
  const pushEdge = (
    from: string,
    to: string,
    kind: MentionEdge['kind'],
    seq: number,
  ) => {
    if (from === to) return;
    const key = `${kind}:${from}->${to}`;
    const existing = edgeMap.get(key);
    if (existing) {
      existing.count += 1;
      existing.lastSeq = Math.max(existing.lastSeq, seq);
      existing.firstSeq = Math.min(existing.firstSeq, seq);
      return;
    }
    edgeMap.set(key, { from, to, kind, count: 1, firstSeq: seq, lastSeq: seq });
  };

  /** 按「@名字」找真实成员：批量成员 `名-1` 也算被点名（内核口径同此）。 */
  const resolveTargets = (mention: string): TeamMember[] =>
    visible.filter(
      (member) => member.name === mention || member.name.startsWith(`${mention}-`),
    );

  for (const message of messages) {
    if (message.sender === 'system') continue;
    maxSeq = Math.max(maxSeq, message.seq);
    minSeq = Math.min(minSeq, message.seq);
    if (names.has(message.sender) || isCoordinatorSender(message.sender)) {
      active.add(message.sender);
    }
    for (const mention of message.mentions) {
      if (mention === 'all') {
        for (const target of visible) {
          if (target.name === message.sender) continue;
          pushEdge(message.sender, target.name, 'all', message.seq);
        }
        continue;
      }
      for (const target of resolveTargets(mention)) {
        pushEdge(message.sender, target.name, 'mention', message.seq);
        active.add(target.name);
      }
    }
    if (message.dmTo) active.add(message.dmTo);
  }

  const nodes: MentionNode[] = visible.map((member) => ({
    name: member.name,
    role: member.role,
    state: deriveMemberDisplayState(member, { messages }),
    // 活跃 = 说过话、被点过、或被私聊过。协调员建队时必然说过话，所以通常是 true。
    active: active.has(member.name),
  }));
  return {
    nodes,
    edges: [...edgeMap.values()],
    minSeq: Number.isFinite(minSeq) ? minSeq : 0,
    maxSeq,
  };
}

/**
 * 回放：把图裁到「已播放到 cursorSeq」的样子。
 *
 * 线宽按已播放的留言比例缩（`count` 只保留已经发生的那几次），
 * 而不是把整场的边一次性画出来再淡入——后者会让「第二步」看起来像终局。
 */
export function replayGraphAt(graph: MentionGraph, cursorSeq: number): MentionGraph {
  const edges: MentionEdge[] = [];
  for (const edge of graph.edges) {
    if (edge.firstSeq > cursorSeq) continue;
    const span = Math.max(1, edge.lastSeq - edge.firstSeq + 1);
    const played = Math.min(span, cursorSeq - edge.firstSeq + 1);
    edges.push({
      ...edge,
      count: Math.max(1, Math.round((edge.count * played) / span)),
      lastSeq: Math.min(edge.lastSeq, cursorSeq),
    });
  }
  const touching = new Set<string>();
  for (const edge of edges) {
    touching.add(edge.from);
    touching.add(edge.to);
  }
  const connected = graph.nodes.filter((node) => touching.has(node.name));
  // 一条边都还没发生时不画孤零零的节点坟场，保留完整花名册更诚实。
  return { ...graph, edges, nodes: connected.length > 0 ? connected : graph.nodes };
}

export interface GraphPoint {
  name: string;
  x: number;
  y: number;
}

/**
 * 关系图布局：协调员在顶部居中，其余成员在下半圆均匀铺开。
 *
 * 不用力导向（要引入依赖且每次结果不同，回放会跳）；这是**稳定**布局：
 * 同一份花名册任何时候都画在同一个位置，用户才认得出「谁在哪儿」。
 */
export function layoutMentionGraph(
  nodes: readonly MentionNode[],
  width: number,
  height: number,
): GraphPoint[] {
  if (nodes.length === 0) return [];
  const coordinator = nodes.find((node) => node.role === 'coordinator');
  const rest = nodes.filter((node) => node !== coordinator);
  const points: GraphPoint[] = [];
  const cx = width / 2;
  const rx = width * 0.36;
  const ry = height * 0.28;

  // 协调员固定顶部居中：它是一切边的源头，位置若随人数漂移，用户就认不出图了。
  if (coordinator) {
    points.push({ name: coordinator.name, x: cx, y: height * 0.16 });
  }
  // 其余成员沿底部拱形均匀铺开（中间略高、两端略低），人多了也不重叠。
  rest.forEach((node, index) => {
    const total = Math.max(1, rest.length);
    const t = (index + 1) / (total + 1);
    const angle = Math.PI * (1 - t);
    points.push({
      name: node.name,
      x: cx + Math.cos(angle) * rx,
      y: height * 0.82 - Math.sin(angle) * ry,
    });
  });
  return points;
}

export function edgeStrokeWidth(count: number): number {
  return Math.min(6, 1.4 + Math.log2(1 + count) * 1.6);
}

// ---------------------------------------------------------------- 叙述者摘要

export interface NarratorTask {
  title: string;
  state: 'run' | 'done' | 'wait';
  body: string;
}

export interface NarratorViewParsed {
  headline: string;
  phase: string;
  asOfSeq: number;
  tasks: NarratorTask[];
  risks: string[];
  /** 是否来自叙述者真实总览（false = 宿主兜底的基础摘要）。 */
  fromNarrator: boolean;
}

const TASK_STATE_ALIASES: Record<string, NarratorTask['state']> = {
  run: 'run',
  running: 'run',
  active: 'run',
  working: 'run',
  done: 'done',
  complete: 'done',
  completed: 'done',
  finished: 'done',
  wait: 'wait',
  waiting: 'wait',
  blocked: 'wait',
  todo: 'wait',
  pending: 'wait',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

/**
 * 解析叙述者总览 JSON。
 *
 * 为什么这么宽容：总览是**模型写的**（经宿主代写入库），形状由模型决定，
 * 写歪一点就让整块摘要变白屏是不可接受的。任何字段读不出来就退回兜底，
 * 坏 JSON 直接当没有总览——绝不把 `undefined` 渲染到界面上。
 */
export function parseNarratorView(
  view: TeamView | null,
  fallback: { headline: string; phase: string; asOfSeq: number },
): NarratorViewParsed {
  if (!view || !view.viewJson) {
    return {
      headline: fallback.headline,
      phase: fallback.phase,
      asOfSeq: Math.max(fallback.asOfSeq, view?.asOfSeq ?? 0),
      tasks: [],
      risks: [],
      fromNarrator: false,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(view.viewJson);
  } catch {
    return {
      headline: fallback.headline,
      phase: fallback.phase,
      asOfSeq: Math.max(fallback.asOfSeq, view.asOfSeq),
      tasks: [],
      risks: [],
      fromNarrator: false,
    };
  }
  const record = asRecord(raw);
  if (!record) {
    return {
      headline: fallback.headline,
      phase: fallback.phase,
      asOfSeq: Math.max(fallback.asOfSeq, view.asOfSeq),
      tasks: [],
      risks: [],
      fromNarrator: false,
    };
  }

  const tasks: NarratorTask[] = [];
  const rawTasks = Array.isArray(record.tasks) ? record.tasks : [];
  for (const item of rawTasks) {
    const task = asRecord(item);
    if (!task) continue;
    const title = readString(task.title) ?? readString(task.name);
    if (!title) continue;
    const stateKey = (readString(task.state) ?? 'wait').toLowerCase();
    tasks.push({
      title,
      state: TASK_STATE_ALIASES[stateKey] ?? 'wait',
      body: readString(task.body) ?? readString(task.detail) ?? '',
    });
  }

  // 没有 tasks 时把 recent 当成「最近发生了什么」的紧凑列表，不吃掉真实信息。
  if (tasks.length === 0 && Array.isArray(record.recent)) {
    for (const item of record.recent.slice(-6)) {
      const recent = asRecord(item);
      if (!recent) continue;
      const preview = readString(recent.preview);
      if (!preview) continue;
      tasks.push({
        title: readString(recent.from) ?? t('team.message'),
        state: 'done',
        body: preview,
      });
    }
  }

  const risks: string[] = [];
  const rawRisks = Array.isArray(record.risks) ? record.risks : [];
  for (const risk of rawRisks) {
    const text = readString(risk);
    if (text) risks.push(text);
  }

  return {
    headline:
      readString(record.headline) ??
      readString(record.summary) ??
      fallback.headline,
    phase: readString(record.phase) ?? fallback.phase,
    asOfSeq:
      typeof record.asOfSeq === 'number' && Number.isFinite(record.asOfSeq)
        ? Math.max(0, Math.trunc(record.asOfSeq))
        : Math.max(fallback.asOfSeq, view.asOfSeq),
    tasks,
    risks,
    fromNarrator: true,
  };
}

// 阶段来自已保存的叙述者输出，可能包含内部状态码、中英文状态名或自定义描述。
const NARRATOR_PHASES = [
  ['team.idle', 'idle', 'standby'],
  ['team.inProgress', 'working', 'running', 'active', 'in_progress', '干活中', '工作中'],
  ['team.phaseBlocked', 'blocked'],
  ['team.phaseWaiting', 'waiting'],
  ['team.phaseWaitingPeer', 'waiting-peer', '等队友', 'waiting for a teammate'],
  ['team.stateNeedsYou', 'needs-you', '等你批准', 'awaiting your approval'],
  ['team.paused', 'paused'],
  ['team.completed', 'done', 'completed', 'finished'],
  ['team.stateStopped', 'stopped', '已停止'],
  ['team.stateFailed', 'failed', 'error', '失败', '已失败'],
] as const satisfies readonly (readonly [TranslationKey, ...string[]])[];

export function formatNarratorPhase(phase: string | null | undefined): string {
  const trimmed = phase?.trim();
  if (!trimmed) return t('team.idle');
  const normalized = trimmed.toLowerCase();
  const match = NARRATOR_PHASES.find(([key, ...aliases]) =>
    aliases.some((alias) => alias === normalized) ||
    translate('zh-CN', key) === normalized ||
    translate('en-US', key).toLowerCase() === normalized,
  );
  if (match) return t(match[0]);
  return /\p{Script=Han}/u.test(trimmed) ? trimmed : t('team.inProgress');
}

/** 没有叙述者时的基础摘要：从真实花名册与板头算，不编造进度。 */
export function fallbackNarratorSummary(
  team: Team | null,
  members: readonly TeamMember[],
  messages: readonly BoardMessage[],
): { headline: string; phase: string; asOfSeq: number } {
  const visible = members.filter(
    (member) =>
      member.state !== 'killed' &&
      member.role !== 'coordinator' &&
      !isSystemMemberRole(member.role),
  );
  const working = visible.filter(
    (member) => deriveMemberDisplayState(member, { messages }) === 'working',
  ).length;
  const pending = visible.filter(
    (member) => deriveMemberDisplayState(member, { messages }) === 'needs-you',
  ).length;
  const head = messages.at(-1)?.seq ?? 0;
  const title = teamDisplayTitle(team?.title);
  if (working > 0) {
    return {
      headline: pending > 0
        ? t('team.summaryWorkingAndPending', { title, working, pending })
        : t('team.summaryWorking', { title, working }),
      phase: 'working',
      asOfSeq: head,
    };
  }
  return {
    headline: t('team.summaryIdle', { title, members: visible.length }),
    phase: 'idle',
    asOfSeq: head,
  };
}

// ---------------------------------------------------------------- 叙述者自定义页

/**
 * 叙述者自定义页的沙箱外壳：注入 CSP，禁止一切网络与父页面访问。
 *
 * 为什么必须注入：`srcDoc` 里的页面是**模型写的**，等同不可信输入。
 * 光靠 iframe `sandbox`（不给 allow-same-origin）还不够——默认 CSP 会放行图片/字体
 * 外链，等于给了模型一个「悄悄发请求」的出口。这里把出口全部关掉。
 */
export function buildSandboxDocument(html: string): string {
  const csp =
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; script-src 'unsafe-inline'";
  const meta = `<meta http-equiv="Content-Security-Policy" content="${csp}">`;
  const sanitized = html.replace(/<meta(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gi, (tag) => {
    const attributes = tag.slice(5, -1).matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s'"=<>`]+)))?/g);
    for (const [, name, doubleQuoted, singleQuoted, unquoted] of attributes) {
      const value = (doubleQuoted ?? singleQuoted ?? unquoted ?? '').trim().toLowerCase();
      if (name.toLowerCase() === 'http-equiv' && value.replace(/\/$/, '') === 'content-security-policy') return '';
    }
    return tag;
  });
  // 按完整属性匹配开始标签，让宿主 CSP 成为 head 的第一个子元素。
  const space = String.raw`[ \t\n\f\r]`;
  const tagEnd = String.raw`(?:${space}+[^\s"'<>/=]+(?:${space}*=${space}*(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+))?)*${space}*/?>`;
  const head = new RegExp(
    String.raw`^${space}*(?:<!doctype${space}+html${space}*>${space}*)?(?:<html${tagEnd}${space}*)?<head${tagEnd}`,
    'i',
  );
  if (head.test(sanitized)) return sanitized.replace(head, (prefix) => `${prefix}${meta}`);
  return `<!DOCTYPE html><html><head>${meta}</head><body>${sanitized}</body></html>`;
}

/**
 * 自定义页体积判定。
 *
 * 契约上限 64KB 是**字节**（UTF-8），不是字符数：中文一个字 3 字节，
 * 用 `html.length` 判会把 21KB 中文页放进来然后由存储层拒写，用户看到的就是「保存失败」。
 */
export function measureViewHtml(html: string): { bytes: number; tooLarge: boolean } {
  let bytes = html.length;
  if (typeof TextEncoder !== 'undefined') {
    bytes = new TextEncoder().encode(html).length;
  }
  return { bytes, tooLarge: bytes > TEAM_VIEW_MAX_BYTES };
}

/** 看门狗：iframe 超过这个时间没 load 完就当它坏了，给可操作的兜底。 */
export const TEAM_VIEW_LOAD_TIMEOUT_MS = 6000;

// ---------------------------------------------------------------- 面板阶段

export type TeamBoardPhase = 'unsupported' | 'loading' | 'error' | 'empty' | 'ready';

/**
 * 看板状态机（纯函数，测试直接钉它）。
 *
 * 优先级刻意这么排：宿主没团队能力 > 加载中 > 出错 > 没队 > 就绪。
 * 「没队」必须先于「出错」判断的反面——有错误时哪怕队为空也要先报错，
 * 否则用户点了「组建团队」失败却看到一张「这个会话还没有团队」的空态，等于没反馈。
 */
export function resolveBoardPhase(input: {
  hostUnsupported: boolean;
  loading: boolean;
  error: string | null;
  hasTeam: boolean;
}): TeamBoardPhase {
  if (input.hostUnsupported) return 'unsupported';
  if (input.error) return 'error';
  if (input.loading) return 'loading';
  if (!input.hasTeam) return 'empty';
  return 'ready';
}

/** 团队用量合计（团队卡只报 token，不换算金额——既定裁决）。 */
export function teamTotalTokens(
  memberUsage: readonly MemberUsage[],
  fallback: TeamStatus['totalUsage'] | null,
): number {
  let sum = 0;
  for (const usage of memberUsage) {
    sum += Number.isFinite(usage.totalTokens) ? usage.totalTokens : 0;
  }
  if (sum > 0) return sum;
  const fallbackTotal = fallback?.totalTokens;
  return typeof fallbackTotal === 'number' && Number.isFinite(fallbackTotal) ? fallbackTotal : 0;
}

// ---------------------------------------------------------------- 编辑工具

/**
 * 组装一条要在板上发出去的话：补上收件人语境。
 *
 * 不自动加 @：用户写什么就发什么，唤醒谁由用户自己在正文里点名（界面上有提示）。
 * 这里只做两件必要的事——去掉首尾空白、拒绝空内容。
 */
export function normalizeBoardDraft(text: string): string | null {
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** 板上要唤醒谁：给输入框下方的提示与「这条会不会叫醒人」的判断用。 */
export function detectMentionTargets(
  text: string,
  memberNames: readonly string[],
): { members: string[]; broadcast: boolean; channels: string[] } {
  const members = new Set<string>();
  const channels = new Set<string>();
  let broadcast = false;
  for (const match of text.matchAll(/@#([^\s@#]{1,60})/g)) {
    if (match[1]) channels.add(match[1]);
  }
  for (const match of text.matchAll(/@([^\s@#，,。.、：:；;！!？?（）()【】[\]"'「」『』]{1,60})/g)) {
    const raw = match[1];
    if (!raw) continue;
    if (raw === 'all') {
      broadcast = true;
      continue;
    }
    for (const name of memberNames) {
      if (name === raw || name.startsWith(`${raw}-`)) members.add(name);
    }
  }
  return { members: [...members], broadcast, channels: [...channels] };
}

/** 供测试与源码门禁共用的禁用词（界面文案纪律：禁金额、禁 Swarm、禁内部术语）。 */
export const TEAM_UI_FORBIDDEN_WORDS = [
  'Swarm',
  'swarm',
  '金额',
  '费用',
  '成本',
  '计价',
  '租约',
  'lease',
] as const;

export function findForbiddenWords(text: string): string[] {
  return TEAM_UI_FORBIDDEN_WORDS.filter((word) => text.includes(word));
}

/** 耐久状态 → 抽屉里的一行短词（不需要留言窗口的地方用）。 */
export function memberStateLabel(state: TeamMemberState): string {
  switch (state) {
    case 'working':
      return t('team.stateWorking');
    case 'waiting':
      return t('team.stateParked');
    case 'stopped':
      return t('team.stateStopped');
    case 'killed':
      return t('team.stateArchived');
    default:
      return state;
  }
}