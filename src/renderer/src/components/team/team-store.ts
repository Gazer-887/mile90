import { t } from '@shared/i18n/index.js';
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type {
  BoardMessage,
  CreateTeamInput,
  Team,
  TeamMember,
  TeamMemberPromoteDraft,
  TeamPostMessageInput,
  TeamStatus,
  TeamTemplate,
  TeamView,
} from '@shared/contracts';
import type { DesktopBridge } from '@shared/desktop';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import {
  resolveBoardPhase,
  type TeamBoardPhase,
} from './team-view-model';

/**
 * 团队数据的**唯一读取入口**（渲染层）。
 *
 * 为什么要有这一层：胶囊、看板页签、成员抽屉可能同时挂在一个窗口里，
 * 各写一个 useEffect 去轮询 TEAM_STATUS 会变成「三个组件三份真相」——
 * 胶囊说 4 人干活、抽屉说 3 人，用户只能怀疑整个界面。
 * 这里按会话（= 团队的归属会话）共享一份快照、一条订阅，谁读都用同一份。
 *
 * 三条口径：
 * - **宿主没有团队能力时如实降级**（`unsupported`），不假装「没有团队」——
 *   这两种情况用户该看到的话完全不同。
 * - **事件只触发重读，不做增量拼接**：`TEAM_EVENT` 本身已经节流，
 *   但事件可能乱序/丢失（窗口刚订阅那几条就收不到），重读才是幂等的。
 * - **重读带 120ms 合并窗口**：一次建队会连发「成员入册」「系统行」「状态」若干事件，
 *   不合并就是十几次 IPC。
 */

const MESSAGES_LIMIT = 120;
const REFETCH_DEBOUNCE_MS = 120;

export interface TeamSnapshot {
  phase: TeamBoardPhase;
  error: string | null;
  team: Team | null;
  status: TeamStatus | null;
  messages: BoardMessage[];
  view: TeamView | null;
  /** 读板游标：用户看到的最新 seq（「未读」计数基准）。 */
  lastSeenSeq: number;
  loadedAt: number;
}

const EMPTY_SNAPSHOT: TeamSnapshot = {
  phase: 'loading',
  error: null,
  team: null,
  status: null,
  messages: [],
  view: null,
  lastSeenSeq: 0,
  loadedAt: 0,
};

/** 无团队时的稳定空快照（供胶囊等组件无条件挂审批订阅 hook 用，避免每帧新建对象）。 */
export const EMPTY_TEAM_SNAPSHOT: TeamSnapshot = { ...EMPTY_SNAPSHOT, phase: 'empty' };

/** 未挂宿主的初始态：直接就是「能力不可用」，不让界面先闪一下空态。 */
function initialSnapshot(hostUnsupported: boolean): TeamSnapshot {
  return hostUnsupported
    ? { ...EMPTY_SNAPSHOT, phase: 'unsupported' }
    : EMPTY_SNAPSHOT;
}

interface Entry {
  snapshot: TeamSnapshot;
  listeners: Set<() => void>;
  inflight: Promise<void> | null;
  debounce: ReturnType<typeof setTimeout> | null;
  /** 已发起过首读（避免每次挂载都重置 loadig）。 */
  started: boolean;
}

const entries = new Map<string, Entry>();
let globalUnsubscribe: (() => void) | null = null;

function bridgeOrNull(): DesktopBridge | null {
  const bridge = getBridgeOrNull();
  return bridge && typeof bridge.listSessions === 'function' ? (bridge as DesktopBridge) : null;
}

/**
 * 宿主团队能力的最小完整判据。
 *
 * 为什么不是「查一个方法就够」：`teamGetBySession` 只负责「当前会话 → 当前队」，
 * 后面每一个视图都要**用它之外**的方法——读板靠 `teamRead`、花名册靠 `teamStatus`、
 * 发帖靠 `teamPost`。只查一个方法等于「门开着但屋里没家具」：界面会放行到就绪态，
 * 然后在真实调用时炸成「读取团队信息失败」，用户看到的是一个坏掉的面板而不是
 * 「这个宿主不支持团队」的如实说明（fail-closed 而不是 fail-late）。
 *
 * 挑这五个是因为它们覆盖「看一眼 + 说一句」的最小闭环：
 * 定位队伍（getBySession）→ 读板（read）→ 读花名册/用量（status）→ 发帖（post）→ 兜底动作（stopAll）。
 * 其余方法（换模型/合并/模板）缺失时由各自的错误处理兜住，不拖垮基本可用性。
 */
const REQUIRED_TEAM_HOST_METHODS = [
  'teamGetBySession',
  'teamRead',
  'teamStatus',
  'teamPost',
  'teamStopAll',
] as const;

/** 团队能力是否挂上（关键方法必须齐；缺任何一个都按「宿主未提供」处理）。 */
export function hasTeamHost(): boolean {
  const bridge = getBridgeOrNull();
  if (!bridge) return false;
  const record = bridge as unknown as Record<string, unknown>;
  return REQUIRED_TEAM_HOST_METHODS.every((name) => typeof record[name] === 'function');
}

/** 缺了哪些方法（排障与文案用：告诉用户「宿主缺哪一块」而不是笼统「不支持」）。 */
export function missingTeamHostMethods(): string[] {
  const bridge = getBridgeOrNull();
  if (!bridge) return [...REQUIRED_TEAM_HOST_METHODS];
  const record = bridge as unknown as Record<string, unknown>;
  return REQUIRED_TEAM_HOST_METHODS.filter((name) => typeof record[name] !== 'function');
}

function entryOf(sessionId: string): Entry {
  let entry = entries.get(sessionId);
  if (!entry) {
    entry = {
      snapshot: initialSnapshot(!hasTeamHost()),
      listeners: new Set(),
      inflight: null,
      debounce: null,
      started: false,
    };
    entries.set(sessionId, entry);
  }
  return entry;
}

function emit(entry: Entry): void {
  for (const listener of entry.listeners) {
    try {
      listener();
    } catch {
      // 单个订阅者抛错不能拖垮其它视图。
    }
  }
}

function setSnapshot(entry: Entry, next: TeamSnapshot): void {
  entry.snapshot = next;
  emit(entry);
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return t('team.teamLoadFailed');
}

/** 读一次（幂等）。并发调用共用同一个 in-flight Promise。 */
export function refreshTeam(sessionId: string): Promise<void> {
  const bridge = bridgeOrNull();
  const entry = entryOf(sessionId);
  if (!bridge?.teamGetBySession) {
    setSnapshot(entry, { ...EMPTY_SNAPSHOT, phase: 'unsupported' });
    return Promise.resolve();
  }
  if (entry.inflight) return entry.inflight;

  entry.started = true;
  if (entry.snapshot.team === null && entry.snapshot.error === null) {
    setSnapshot(entry, { ...entry.snapshot, phase: 'loading' });
  }

  entry.inflight = (async () => {
    try {
      const team = await bridge.teamGetBySession?.(sessionId) ?? null;
      if (!team) {
        setSnapshot(entry, {
          ...EMPTY_SNAPSHOT,
          phase: resolveBoardPhase({
            hostUnsupported: false,
            loading: false,
            error: null,
            hasTeam: false,
          }),
          loadedAt: Date.now(),
        });
        return;
      }
      const [status, board, view] = await Promise.all([
        bridge.teamStatus?.(team.id) ?? Promise.resolve(null),
        bridge.teamRead?.({ teamId: team.id, limit: MESSAGES_LIMIT }) ?? Promise.resolve([]),
        bridge.teamGetView?.(team.id) ?? Promise.resolve(null),
      ]);
      const messages = Array.isArray(board) ? board : [];
      setSnapshot(entry, {
        phase: resolveBoardPhase({
          hostUnsupported: false,
          loading: false,
          error: null,
          hasTeam: true,
        }),
        error: null,
        team,
        status,
        messages,
        view,
        lastSeenSeq: Math.max(entry.snapshot.lastSeenSeq, messages.at(-1)?.seq ?? 0),
        loadedAt: Date.now(),
      });
    } catch (err) {
      setSnapshot(entry, {
        ...entry.snapshot,
        phase: 'error',
        error: messageOf(err),
        loadedAt: Date.now(),
      });
    } finally {
      entry.inflight = null;
    }
  })();

  return entry.inflight;
}

function scheduleRefresh(sessionId: string): void {
  const entry = entryOf(sessionId);
  if (entry.debounce) clearTimeout(entry.debounce);
  entry.debounce = setTimeout(() => {
    entry.debounce = null;
    void refreshTeam(sessionId);
  }, REFETCH_DEBOUNCE_MS);
}

/**
 * 让某个会话开始跟踪团队：首读 + 订阅事件。
 *
 * 首读只做一次（`started` 标记），重复挂载（胶囊 + 看板同时在）不会重复拉；
 * 退订交给 `subscribeTeamSnapshot`，这里返回的清理函数不做额外事。
 */
export function trackTeam(sessionId: string): () => void {
  const bridge = bridgeOrNull();
  const entry = entryOf(sessionId);
  if (!entry.started) void refreshTeam(sessionId);

  if (bridge?.onTeamEvent && !globalUnsubscribe) {
    globalUnsubscribe = bridge.onTeamEvent((event) => {
      // 事件自带 teamId，但要落到会话维度才能复用同一份快照；
      // 这里按「哪个 entry 的 team.id 命中」派发，没命中就全体刷新（新队刚建时都还没缓存）。
      let hit = false;
      for (const [sid, candidate] of entries) {
        if (candidate.snapshot.team?.id === event.teamId) {
          scheduleRefresh(sid);
          hit = true;
        }
      }
      if (!hit) {
        for (const sid of entries.keys()) scheduleRefresh(sid);
      }
    });
  }

  // 全局订阅在一个窗口生命周期内保持：反复订阅/退订会被预加载层的惰性订阅吞掉中间事件。
  return () => undefined;
}

export function subscribeTeamSnapshot(sessionId: string, listener: () => void): () => void {
  const entry = entryOf(sessionId);
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
  };
}

export function getTeamSnapshot(sessionId: string): TeamSnapshot {
  return entryOf(sessionId).snapshot;
}

/** 标记「我看到最新了」，用于未读计数归零。 */
export function markTeamSeen(sessionId: string): void {
  const entry = entryOf(sessionId);
  const latest = entry.snapshot.messages.at(-1)?.seq ?? 0;
  if (latest <= entry.snapshot.lastSeenSeq) return;
  setSnapshot(entry, { ...entry.snapshot, lastSeenSeq: latest });
}

/**
 * 读团队快照（组件用）。
 *
 * `useSyncExternalStore` 而不是 useState+useEffect：快照是模块级共享的，
 * 用 effect 同步会先渲染一帧空态再跳成有队，用户看到闪烁；
 * 它同时保证 SSR / 测试环境（没有宿主）也返回确定值。
 */
export function useTeamSnapshot(sessionId: string | null | undefined): TeamSnapshot {
  const sid = sessionId ?? '';
  const subscribe = useCallback(
    (listener: () => void) => (sid ? subscribeTeamSnapshot(sid, listener) : () => undefined),
    [sid],
  );
  const getSnapshot = useCallback(() => (sid ? getTeamSnapshot(sid) : EMPTY_SNAPSHOT), [sid]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (!sid) return undefined;
    return trackTeam(sid);
  }, [sid]);

  return snapshot;
}

// ---------------------------------------------------------------- 动作

export interface TeamActionResult {
  ok: boolean;
  message: string;
}

function ok(message = ''): TeamActionResult {
  return { ok: true, message };
}

function fail(err: unknown): TeamActionResult {
  return { ok: false, message: messageOf(err) };
}

/**
 * 团队动作的统一出口。
 *
 * 每个动作成功后**主动重读**：事件是旁路（可能被节流丢掉），
 * 但用户点了「停下」就必须看到那个人停下，不能赌广播。
 */
async function run(
  sessionId: string,
  action: (bridge: DesktopBridge) => Promise<unknown>,
  successMessage = '',
): Promise<TeamActionResult> {
  const bridge = bridgeOrNull();
  if (!bridge) return fail(t('team.desktopBridgeUnavailable'));
  try {
    await action(bridge);
    await refreshTeam(sessionId);
    return ok(successMessage);
  } catch (err) {
    return fail(err);
  }
}

/**
 * 席位升格：先取草稿（纯读），用户改完再调 `promoteTeamMember` 落地。
 *
 * 为什么草稿也要经过后端：slug 去重、作用域跟随项目、默认权限都要看真实数据，
 * 前端凭界面上的名字猜出来的 slug 会在保存时撞唯一约束。
 *
 * 这两个方法**不进** REQUIRED_TEAM_HOST_METHODS：那份清单是「看板能不能用」的底线
 * （定位队伍/读板/读花名册/发帖/急停），升格是可选增强，旧宿主缺它不该让整个看板不可用。
 * 缺失时由下面各自的错误文案兜住。
 */
export async function fetchMemberPromoteDraft(
  sessionId: string,
  memberId: string,
): Promise<TeamMemberPromoteDraft> {
  const bridge = bridgeOrNull();
  if (!bridge?.teamMemberPromoteDraft) throw new Error(t('team.agentSaveUnavailable'));
  return bridge.teamMemberPromoteDraft(memberId, sessionId);
}

export function promoteTeamMember(
  sessionId: string,
  draft: TeamMemberPromoteDraft,
): Promise<TeamActionResult> {
  return run(
    sessionId,
    (bridge) =>
      bridge.teamMemberPromote?.(draft, sessionId) ??
      Promise.reject(new Error(t('team.agentSaveUnavailable'))),
    t('team.memberSavedAsAgent'),
  );
}

export function createTeam(
  sessionId: string,
  input: { title: string; teamReadonly?: boolean; templateId?: string | null },
): Promise<TeamActionResult> {
  return run(
    sessionId,
    (bridge) =>
      bridge.teamCreate?.({
        coordinatorSessionId: sessionId,
        title: input.title,
        ...(input.teamReadonly === undefined ? {} : { teamReadonly: input.teamReadonly }),
        ...(input.templateId === undefined ? {} : { templateId: input.templateId }),
      } satisfies CreateTeamInput) ?? Promise.reject(new Error(t('team.teamCreateUnavailable'))),
    t('team.teamCreated'),
  );
}

/** 读取未归档的团队模板列表（宿主未提供或出错时返回空数组，不伪造条目）。 */
export async function listTeamTemplates(): Promise<TeamTemplate[]> {
  const bridge = bridgeOrNull();
  if (!bridge?.teamTemplateList) return [];
  try {
    const list = await bridge.teamTemplateList(false);
    return Array.isArray(list) ? list.filter((tpl) => tpl.archivedAt === null) : [];
  } catch {
    return [];
  }
}

export function postTeamMessage(
  sessionId: string,
  input: { teamId: string; text: string; channel?: string; dmTo?: string | null },
): Promise<TeamActionResult> {
  return run(
    sessionId,
    (bridge) =>
      bridge.teamPost?.({
        teamId: input.teamId,
        // 用户视角：宿主按 actorSessionId 反查身份，这里必须声明 coordinator（契约必填）。
        sender: 'coordinator',
        text: input.text,
        ...(input.channel === undefined ? {} : { channel: input.channel }),
        ...(input.dmTo === undefined ? {} : { dmTo: input.dmTo }),
      } satisfies TeamPostMessageInput) ?? Promise.reject(new Error(t('team.teamPostUnavailable'))),
  );
}

export function setTeamReadonly(
  sessionId: string,
  teamId: string,
  readonly: boolean,
): Promise<TeamActionResult> {
  return run(
    sessionId,
    (bridge) =>
      bridge.teamSetReadonly?.({ teamId, readonly }) ??
      Promise.reject(new Error(t('team.readonlyUnavailable'))),
    readonly ? t('team.teamNowReadonly') : t('team.teamNowWritable'),
  );
}

export async function stopTeamMember(
  sessionId: string,
  teamId: string,
  memberId: string,
): Promise<TeamActionResult> {
  const bridge = bridgeOrNull();
  if (!bridge) return fail(t('team.desktopBridgeUnavailable'));
  if (!bridge.teamStopMember) return fail(t('team.memberStopUnavailable'));
  try {
    const result = await bridge.teamStopMember({ teamId, memberId });
    await refreshTeam(sessionId);
    if (result && result.stopped === false) {
      return { ok: false, message: t('team.memberStopFailed') };
    }
    return ok(t('team.memberStopRequested'));
  } catch (err) {
    return fail(err);
  }
}

export function stopTeamAll(sessionId: string, teamId: string): Promise<TeamActionResult> {
  return run(
    sessionId,
    (bridge) =>
      bridge.teamStopAll?.(teamId) ?? Promise.reject(new Error(t('team.stopTeamUnavailable'))),
    t('team.teamStopRequested'),
  );
}

export async function resumeTeamAll(
  sessionId: string,
  teamId: string,
): Promise<TeamActionResult> {
  const bridge = bridgeOrNull();
  if (!bridge) return fail(t('team.desktopBridgeUnavailable'));
  if (!bridge.teamResumeAll) return fail(t('team.resumeUnavailable'));
  try {
    const result = await bridge.teamResumeAll(teamId);
    await refreshTeam(sessionId);
    const resumed = typeof result?.resumed === 'number' ? result.resumed : 0;
    return ok(resumed > 0 ? t('team.membersResumed', { count: resumed }) : t('team.noMembersToResume'));
  } catch (err) {
    return fail(err);
  }
}

export function disbandTeam(sessionId: string, teamId: string): Promise<TeamActionResult> {
  return run(
    sessionId,
    (bridge) =>
      bridge.teamDisband?.({ teamId }) ?? Promise.reject(new Error(t('team.disbandUnavailable'))),
    t('team.teamDisbanded'),
  );
}

export function setMemberModel(
  sessionId: string,
  teamId: string,
  memberId: string,
  modelId: string | null,
  providerId?: string | null,
): Promise<TeamActionResult> {
  return run(
    sessionId,
    (bridge) =>
      bridge.teamSetMemberModel?.({ teamId, memberId, modelId, providerId: providerId ?? null }) ??
      Promise.reject(new Error(t('team.memberModelChangeUnavailable'))),
    modelId === null ? t('team.memberModelInherited') : t('team.memberModelChanged'),
  );
}

/**
 * 永久终止成员（只能杀自己拉的帮手；killed 不可复活）。
 *
 * 返回体带 kill 确认缝：有未提交改动时副本被安全闸保留，
 * `workspaceWarning`/`uncommittedCount` 非空——调用方（看板）必须弹二次确认
 * （「有 N 处未提交改动，清理后将无法恢复」），用户确认放弃后走 `releaseMemberWorkspace(force)`。
 * 这里不吞掉 warning：吞掉就等于「安全但沉默」，用户 kill 完不知道要去副本目录捞活。
 */
export interface KillMemberOutcome {
  ok: boolean;
  message: string;
  /** 副本被保留的原因（人话）；null = 已发起清理或本来就没有副本。 */
  workspaceWarning: string | null;
  /** 未提交改动条数（workspaceWarning 非空时有意义）。 */
  uncommittedCount: number;
}

export async function killTeamMember(
  sessionId: string,
  teamId: string,
  memberId: string,
): Promise<KillMemberOutcome> {
  const bridge = bridgeOrNull();
  if (!bridge?.teamKillMember) {
    return { ok: false, message: t('team.memberTerminateUnavailable'), workspaceWarning: null, uncommittedCount: 0 };
  }
  try {
    const result = await bridge.teamKillMember({ teamId, memberId });
    await refreshTeam(sessionId);
    // 兼容旧宿主（返回 TeamMember 而非 Result）：没有 warning 字段就当已清理。
    const warning =
      result && typeof result === 'object' && 'workspaceWarning' in result
        ? (result.workspaceWarning ?? null)
        : null;
    const count =
      result && typeof result === 'object' && 'uncommittedCount' in result
        ? (result.uncommittedCount ?? 0)
        : 0;
    return {
      ok: true,
      message: warning ? t('team.memberTerminatedRetained') : t('team.memberTerminated'),
      workspaceWarning: warning,
      uncommittedCount: count,
    };
  } catch (err) {
    return { ok: false, message: messageOf(err), workspaceWarning: null, uncommittedCount: 0 };
  }
}

/**
 * 显式清理成员副本（kill 确认缝的后半段）：只在用户明确确认放弃后调用。
 * force=true = 无条件清理（用户已确认）；force=false = 仍走防丢活护栏。
 */
export async function releaseMemberWorkspace(
  sessionId: string,
  teamId: string,
  memberId: string,
  force: boolean,
): Promise<TeamActionResult> {
  const bridge = bridgeOrNull();
  if (!bridge?.teamReleaseWorkspace) {
    return fail(t('team.worktreeCleanupUnavailable'));
  }
  try {
    const result = await bridge.teamReleaseWorkspace({ teamId, memberId, force });
    await refreshTeam(sessionId);
    return ok(result?.message ?? (force ? t('team.worktreeCleanupRequested') : t('team.worktreeCleanupProtected')));
  } catch (err) {
    return fail(err);
  }
}

export async function mergeMemberBranch(
  sessionId: string,
  teamId: string,
  memberId: string,
): Promise<TeamActionResult> {
  const bridge = bridgeOrNull();
  if (!bridge) return fail(t('team.desktopBridgeUnavailable'));
  if (!bridge.teamMergeBranch) return fail(t('team.mergeUnavailable'));
  try {
    const result = await bridge.teamMergeBranch({ teamId, memberId });
    await refreshTeam(sessionId);
    if (result?.merged === true) {
      return ok(result.message || t('team.mergeCompleted'));
    }
    return { ok: false, message: result?.message || t('team.mergeDenied') };
  } catch (err) {
    return fail(err);
  }
}

/**
 * 系统成员开关（叙述者 / 监哨）。
 *
 * 为什么走这个通道而不是本地状态：内核是**进程级全局**开关（不分队），
 * 界面若只在本地记住，重启后必然出现「界面显示开、实际没在跑」的假象。
 * 值由宿主写 `app_state`，界面只发意图、读回真实结果。
 */
export async function setSystemMemberEnabled(
  sessionId: string,
  teamId: string,
  role: 'narrator' | 'monitor',
  enabled: boolean,
): Promise<TeamActionResult> {
  const bridge = bridgeOrNull();
  if (!bridge) return fail(t('team.desktopBridgeUnavailable'));
  if (!bridge.teamSetSystemMember) return fail(t('team.systemMemberToggleUnavailable'));
  const label = role === 'narrator' ? t('team.narrator') : t('team.monitor');
  try {
    const result = await bridge.teamSetSystemMember({ teamId, role, enabled });
    await refreshTeam(sessionId);
    if (result && result.enabled !== enabled) {
      return {
        ok: false,
        message: t('team.systemMemberUnchanged', { name: label, state: result.enabled ? t('team.enabledState') : t('team.disabledState') }),
      };
    }
    return ok(enabled ? t('team.systemMemberEnabled', { name: label }) : t('team.systemMemberDisabled', { name: label }));
  } catch (err) {
    return fail(err);
  }
}

/** 复制定格到剪贴板（失败不抛出，界面据此提示）。 */
export async function copyToClipboard(text: string): Promise<boolean> {
  const bridge = bridgeOrNull();
  if (bridge?.copyText) {
    try {
      await bridge.copyText(text);
      return true;
    } catch {
      return false;
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** 在系统文件资源管理器中显示路径（受工作区守卫约束，失败如实返回原因）。 */
export async function revealPath(
  sessionId: string,
  targetPath: string,
): Promise<{ ok: boolean; message: string }> {
  const bridge = bridgeOrNull();
  if (!bridge?.workbenchRevealInFolder) {
    return { ok: false, message: t('team.fileManagerUnavailable') };
  }
  try {
    await bridge.workbenchRevealInFolder({ sessionId, targetPath });
    return { ok: true, message: '' };
  } catch (err) {
    return { ok: false, message: messageOf(err) };
  }
}

// ---------------------------------------------------------------- 测试缝

/** 测试用：清空模块级缓存（不影响真实宿主）。 */
export function __resetTeamStoreForTests(): void {
  for (const entry of entries.values()) {
    if (entry.debounce) clearTimeout(entry.debounce);
  }
  entries.clear();
  globalUnsubscribe = null;
}

/** 测试用：直接塞一份快照，不走 IPC。 */
export function __setTeamSnapshotForTests(sessionId: string, snapshot: TeamSnapshot): void {
  const entry = entryOf(sessionId);
  entry.started = true;
  entry.snapshot = snapshot;
  emit(entry);
}

export interface TeamMembersView {
  /** 在册成员（不含已归档）。 */
  active: TeamMember[];
  /** 已归档（killed）：折叠区。 */
  archived: TeamMember[];
  /** 系统成员（叙述者/监哨），不占编制。 */
  system: TeamMember[];
}

export function splitMemberGroups(members: readonly TeamMember[]): TeamMembersView {
  const active: TeamMember[] = [];
  const archived: TeamMember[] = [];
  const system: TeamMember[] = [];
  for (const member of members) {
    if (member.state === 'killed') {
      archived.push(member);
      continue;
    }
    if (member.role === 'narrator' || member.role === 'monitor') {
      system.push(member);
      continue;
    }
    active.push(member);
  }
  return { active, archived, system };
}
