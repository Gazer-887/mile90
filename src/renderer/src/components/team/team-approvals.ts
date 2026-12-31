import { t } from '@shared/i18n/index.js';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ApprovalRequest, TeamMember, TeamPendingApproval } from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import type { TeamSnapshot } from './team-store';

/**
 * 成员审批上浮（P0-2）。
 *
 * 问题（e2e 实测）：成员在 ask 档触发审批时，请求登记在**成员会话**上，
 * 而界面只按 `activeSessionId`（协调会话）拉待批列表 —— 协调侧永远返回 0 条，
 * 用户既看不见也答不了，成员静默等满 120 秒被判超时失败。
 * 用户默认档就是 ask，所以不修这条，「团队能干活」等于不成立。
 *
 * 修法（方案 1「上浮」，不降级）：宿主把成员会话的审批事件转成 TEAM_EVENT
 * `approval` 广播，并提供 `teamListPendingApprovals(teamId)` 一次聚合全队待决项。
 * 渲染层订阅事件 + 聚合查询，聚合成一张「有成员等你批准」的清单。
 *
 * 数据口径（三层，互为兜底）：
 * - **事件缓存**：`approval` 事件到达即更新本地清单（pending 亮卡；resolved/timedOut
 *   转结果态）。这是最快的路径——审批是一次性等待点，不能等轮询间隔。
 * - **聚合重查**：事件触发时、以及低频兜底轮询（10s，防事件丢失/窗口刚订阅错过），
 *   用 `teamListPendingApprovals` 拿宿主真源全量 pending，与事件缓存对账。
 * - **旧宿主回退**：宿主没有聚合通道时，按花名册里的成员会话 id 逐个
 *   `getPendingApprovals` 查（3s 轮询）。提交侧两条路一样：必须带**成员会话 id**，
 *   内核 `submitInteractiveApproval` 按它校验归属，传协调会话 id 会被拒。
 *
 * 三条纪律：
 * - **只查成员会话**：协调会话的审批本来就由会话自己的审批卡负责，重复拉会出现两张卡。
 * - **失败不说话**：单个查询失败（会话刚销毁/宿主不支持）不能让整块报错——
 *   审批提示是增量信息，查不到就当作没有，绝不用一条红条打断用户。
 * - **结果态要留痕**：已批准/已拒绝/已超时的卡片转结果态展示约 8 秒再消失，
 *   让用户看见「我刚才那一下真的生效了」，而不是卡片凭空蒸发。
 */

/** 旧宿主（无聚合通道）逐会话轮询间隔。 */
export const TEAM_APPROVAL_POLL_MS = 3000;
/** 新宿主事件驱动下的兜底重查间隔：只为防事件丢失，不必密。 */
export const TEAM_APPROVAL_RECONCILE_MS = 10000;
/** 结果态卡片停留时长：够用户看清「已批准/已拒绝/已超时」，又不长期占位。 */
export const TEAM_APPROVAL_SETTLED_TTL_MS = 8000;

export interface MemberPendingApproval {
  /** 成员花名册 id（用于定位是谁）。 */
  memberId: string;
  /** 成员展示名（已按界面口径翻译，协调员→「协调员」）。 */
  memberName: string;
  /** 成员会话 id：提交答复时必须带上它（内核按它校验归属）。 */
  sessionId: string;
  request: ApprovalRequest;
  /** 终态（事件带来）：pending=等作答；resolved=已作答；timedOut=超时。缺省 pending。 */
  state?: 'pending' | 'resolved' | 'timedOut';
  /** resolved 时的最终决定。 */
  decision?: 'approved' | 'denied' | null;
  /** 进入终态的时刻（本地时钟，用于结果态停留计时）。 */
  settledAt?: number;
}

/** 需要查审批的成员会话：排除协调员（它有自己的审批卡）与已归档成员。 */
export function approvalProbeMembers(
  members: readonly TeamMember[],
): Array<Pick<TeamMember, 'id' | 'name' | 'role' | 'sessionId'>> {
  return members
    .filter(
      (member) =>
        member.state !== 'killed' &&
        member.role !== 'coordinator' &&
        typeof member.sessionId === 'string' &&
        member.sessionId.length > 0,
    )
    .map((member) => ({
      id: member.id,
      name: member.name,
      role: member.role,
      sessionId: member.sessionId,
    }));
}

/**
 * 审批「危险度」排序：受保护路径 > 跨工作区 > 执行命令 > 删 > 写/改 > 其余。
 *
 * 为什么排序而不是全量平铺：成员可能同时卡三条，用户只有一双手。
 * 越可能造成不可逆后果的排前面，是这一屏唯一有价值的排序依据。
 */
export function approvalRiskRank(request: ApprovalRequest): number {
  if (request.isProtectedPath) return 100;
  if (request.isCrossWorkspace || request.action.actionType === 'crossWorkspace') return 80;
  switch (request.action.actionType) {
    case 'memory_mutation':
      return 75;
    case 'exec':
      return 70;
    case 'delete':
      return 65;
    case 'write':
    case 'edit':
      return 60;
    case 'network':
      return 50;
    case 'sensitiveRead':
      return 45;
    case 'read':
      return 30;
    default:
      return 40;
  }
}

/** 把聚合结果按危险度降序、同级按请求时间升序（先到先处理）。 */
export function sortPendingApprovals(
  items: readonly MemberPendingApproval[],
): MemberPendingApproval[] {
  return [...items].sort((a, b) => {
    const rank = approvalRiskRank(b.request) - approvalRiskRank(a.request);
    if (rank !== 0) return rank;
    return a.request.requestedAt.localeCompare(b.request.requestedAt);
  });
}

/**
 * 宿主聚合形状（TeamPendingApproval）→ 渲染层形状。
 *
 * `actionType` 已由 ipc-wiring 落盘（#243 additive，2053811）：直取真值做按类型
 * 自适应文案与风险排序。保留一道事实位退档仅作防御（宿主异常缺字段时不编造类型，
 * 按 isCrossWorkspace/isProtectedPath 退一档），正常路径走真值。
 * turnId/callId/digest 只用于回查，界面不消费，给空占位即可（提交只认 approvalId+sessionId）。
 */
export function fromTeamPendingApproval(
  item: TeamPendingApproval,
  nameOf?: (memberId: string, fallback: string) => string,
): MemberPendingApproval {
  const actionType =
    item.actionType ??
    (item.isCrossWorkspace ? 'crossWorkspace' : item.isProtectedPath ? 'sensitiveRead' : 'write');
  return {
    memberId: item.memberId,
    memberName: nameOf ? nameOf(item.memberId, item.memberName) : item.memberName,
    sessionId: item.sessionId,
    state: item.state,
    decision: item.decision,
    request: {
      id: item.approvalId,
      sessionId: item.sessionId,
      turnId: '',
      callId: '',
      action: {
        sessionId: item.sessionId,
        turnId: '',
        callId: '',
        toolName: item.toolName,
        actionType,
        normalizedPath: null,
        cwd: null,
        command: null,
        args: [],
        beforeContentHash: null,
        afterContentHash: null,
        envPolicy: null,
        actionDigest: '',
      },
      summary: item.summary,
      consequence: item.consequence,
      isProtectedPath: item.isProtectedPath,
      isCrossWorkspace: item.isCrossWorkspace,
      sendsToModel: item.sendsToModel,
      requestedAt: item.requestedAt,
      expiresAt: item.expiresAt,
    },
  };
}

/**
 * 拉一次全部成员会话的待批审批（旧宿主回退路径）。
 *
 * 并发查、逐个吞错：某个成员会话刚被销毁（Not found）不该让另外三条也看不见。
 */
export async function fetchMemberPendingApprovals(
  members: readonly TeamMember[],
  nameOf: (member: Pick<TeamMember, 'id' | 'name' | 'role' | 'sessionId'>) => string,
): Promise<MemberPendingApproval[]> {
  const bridge = getBridgeOrNull();
  if (!bridge?.getPendingApprovals) return [];
  const probes = approvalProbeMembers(members);
  if (probes.length === 0) return [];

  const results = await Promise.all(
    probes.map(async (probe) => {
      try {
        const requests = await bridge.getPendingApprovals?.(probe.sessionId);
        if (!Array.isArray(requests)) return [];
        return requests.map<MemberPendingApproval>((request) => ({
          memberId: probe.id,
          memberName: nameOf(probe),
          sessionId: probe.sessionId,
          request,
        }));
      } catch {
        // 会话已销毁 / 宿主未实现：当作没有待批，不打断用户。
        return [];
      }
    }),
  );
  return sortPendingApprovals(results.flat());
}

/** 聚合通道是否可用（新宿主）。不可用走逐会话回退，不假装支持。 */
function hasAggregateChannel(): boolean {
  const bridge = getBridgeOrNull();
  return typeof bridge?.teamListPendingApprovals === 'function';
}

/**
 * 成员审批订阅（组件用）。
 *
 * `nameOf` 由调用方传：界面口径（协调员→「协调员」）属视图层决定，
 * 这一层只负责「查 + 排 + 定时」，不自己发明展示名。
 *
 * 返回的 approvals 含**待决 + 短暂结果态**：待决排前（按危险度），
 * 结果态排后（按结算时间）。计数/黄点只数待决（pendingMemberIds）。
 */
export function useMemberPendingApprovals(
  snapshot: TeamSnapshot,
  nameOf: (member: Pick<TeamMember, 'id' | 'name' | 'role' | 'sessionId'>) => string,
  enabled = true,
): {
  approvals: MemberPendingApproval[];
  /** 立即重查（批准/拒绝后调用，不等下一轮）。 */
  refresh: () => void;
  /** 某成员是否正卡在审批上（徽章/抽屉小黄点用）：只数待决。 */
  pendingMemberIds: Set<string>;
} {
  const teamId = snapshot.team?.id ?? null;
  const members = snapshot.status?.members ?? [];
  const [items, setItems] = useState<MemberPendingApproval[]>([]);
  const nameOfRef = useRef(nameOf);
  nameOfRef.current = nameOf;
  const membersRef = useRef(members);
  membersRef.current = members;
  const [tick, setTick] = useState(0);
  /** 结果态结算时刻表：approvalId → 本地时间。重查对账时据此保留/清理结果态。 */
  const settledRef = useRef(new Map<string, { at: number; item: MemberPendingApproval }>());

  const active = enabled && snapshot.phase === 'ready' && teamId !== null && members.length > 0;
  const aggregate = active && hasAggregateChannel();

  const memberNameOf = useCallback((memberId: string, fallback: string): string => {
    const found = membersRef.current.find((member) => member.id === memberId);
    return found ? nameOfRef.current(found) : fallback;
  }, []);

  /** 聚合重查：宿主真源全量 pending，与本地结果态对账。 */
  const reconcile = useCallback(async () => {
    const bridge = getBridgeOrNull();
    if (!bridge?.teamListPendingApprovals || !teamId) return;
    try {
      const list = await bridge.teamListPendingApprovals({ teamId });
      if (!Array.isArray(list)) return;
      const now = Date.now();
      const pending = list
        .filter((item) => item.state === 'pending')
        .map((item) => fromTeamPendingApproval(item, memberNameOf));
      const pendingIds = new Set(pending.map((item) => item.request.id));
      // 本地结果态：宿主已不再 pending 的，保留到 TTL 到期；重新出现的以宿主为准。
      const settled: MemberPendingApproval[] = [];
      for (const [id, record] of settledRef.current) {
        if (pendingIds.has(id)) {
          settledRef.current.delete(id);
          continue;
        }
        if (now - record.at > TEAM_APPROVAL_SETTLED_TTL_MS) {
          settledRef.current.delete(id);
          continue;
        }
        settled.push(record.item);
      }
      setItems([...sortPendingApprovals(pending), ...settled]);
    } catch {
      // 聚合查失败不打断用户：保留现有清单，等下一次事件/轮询。
    }
  }, [teamId, memberNameOf]);

  // 事件订阅：approval 到达即更新（最快路径），并触发一次聚合对账。
  useEffect(() => {
    if (!active || !teamId) return undefined;
    const bridge = getBridgeOrNull();
    if (!bridge?.onTeamEvent) return undefined;
    const unsubscribe = bridge.onTeamEvent((event) => {
      if (event.type !== 'approval' || event.teamId !== teamId) return;
      const incoming = fromTeamPendingApproval(event.approval, memberNameOf);
      const id = incoming.request.id;
      if (incoming.state === 'pending') {
        settledRef.current.delete(id);
        setItems((prev) => {
          const others = prev.filter((item) => item.request.id !== id);
          const pending = others.filter(
            (item) => item.state !== 'resolved' && item.state !== 'timedOut',
          );
          const settled = others.filter(
            (item) => item.state === 'resolved' || item.state === 'timedOut',
          );
          return [...sortPendingApprovals([...pending, incoming]), ...settled];
        });
      } else {
        const settledItem: MemberPendingApproval = {
          ...incoming,
          settledAt: Date.now(),
        };
        settledRef.current.set(id, { at: Date.now(), item: settledItem });
        setItems((prev) => [
          ...prev.filter(
            (item) =>
              item.request.id !== id && item.state !== 'resolved' && item.state !== 'timedOut',
          ),
          ...prev.filter(
            (item) =>
              item.request.id !== id && (item.state === 'resolved' || item.state === 'timedOut'),
          ),
          settledItem,
        ]);
      }
      void reconcile();
    });
    return unsubscribe;
  }, [active, teamId, memberNameOf, reconcile]);

  // 兜底重查 + 结果态到期清理。聚合通道 10s；旧宿主逐会话 3s。
  useEffect(() => {
    if (!active) {
      setItems([]);
      settledRef.current.clear();
      return undefined;
    }
    let cancelled = false;
    const run = async () => {
      if (aggregate) {
        await reconcile();
      } else {
        const next = await fetchMemberPendingApprovals(membersRef.current, nameOfRef.current);
        if (!cancelled) setItems(next);
      }
      // 结果态 TTL 清理（两条路径共用）。
      const now = Date.now();
      let expired = false;
      for (const [id, record] of settledRef.current) {
        if (now - record.at > TEAM_APPROVAL_SETTLED_TTL_MS) {
          settledRef.current.delete(id);
          expired = true;
        }
      }
      if (expired && !cancelled) {
        setItems((prev) => prev.filter((item) => !(item.settledAt && now - item.settledAt > TEAM_APPROVAL_SETTLED_TTL_MS)));
      }
    };
    void run();
    const timer = setInterval(() => void run(), aggregate ? TEAM_APPROVAL_RECONCILE_MS : TEAM_APPROVAL_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [active, aggregate, tick, teamId, reconcile]);

  const refresh = useCallback(() => setTick((prev) => prev + 1), []);

  const pendingMemberIds = useMemo(
    () =>
      new Set(
        items
          .filter((item) => item.state !== 'resolved' && item.state !== 'timedOut')
          .map((item) => item.memberId),
      ),
    [items],
  );

  return { approvals: items, refresh, pendingMemberIds };
}

/**
 * 答复一条成员审批。
 *
 * 必须带**成员会话 id**：内核 `submitInteractiveApproval` 会校验
 * `request.sessionId === input.sessionId`，传协调会话 id 会被判「审批会话不匹配」。
 * 这正是 P0-2 的隐蔽之处——不是没有答复通道，是答复时必须说清「替谁答」。
 */
export async function respondMemberApproval(input: {
  sessionId: string;
  approvalId: string;
  decision: 'approved' | 'denied';
  reason?: string | null;
}): Promise<{ ok: boolean; message: string }> {
  const bridge = getBridgeOrNull();
  if (!bridge?.respondApproval) {
    return { ok: false, message: t('team.approvalReplyUnavailable') };
  }
  try {
    await bridge.respondApproval({
      sessionId: input.sessionId,
      approvalId: input.approvalId,
      decision: input.decision,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    return { ok: true, message: input.decision === 'approved' ? t('team.approvalApproved') : t('team.approvalDenied') };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : typeof err === 'string' ? err : t('team.approvalReplyFailed');
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    // 优先使用桥接保留的错误码，旧宿主回退到中英文提示。
    if (code === 'NOT_FOUND') {
      return { ok: false, message: t('team.approvalAlreadyHandled') };
    }
    if (code === 'APPROVAL_MISMATCH') {
      return { ok: false, message: t('team.approvalWrongSession') };
    }
    if (/timed\s*out|timeout|expired|超时|失效/i.test(message)) {
      return { ok: false, message: t('team.approvalRequestExpired') };
    }
    if (/not\s*found|不存在|未找到/i.test(message)) {
      return { ok: false, message: t('team.approvalAlreadyHandled') };
    }
    if (/mismatch|wrong session|another session|不匹配|归属/i.test(message)) {
      return { ok: false, message: t('team.approvalWrongSession') };
    }
    return { ok: false, message };
  }
}

/** 审批动作类型的人话标签（界面不出现 `crossWorkspace` 这类内部词）。 */
export const APPROVAL_ACTION_LABELS: Record<ApprovalRequest['action']['actionType'], string> = {
  get read() { return t('team.approvalReadFile'); },
  get write() { return t('team.approvalWriteFile'); },
  get edit() { return t('team.approvalEditFile'); },
  get delete() { return t('team.approvalDeleteFile'); },
  get exec() { return t('team.approvalRunCommand'); },
  get network() { return t('team.approvalAccessNetwork'); },
  get crossWorkspace() { return t('team.approvalAccessOutsideWorkspace'); },
  get sensitiveRead() { return t('team.approvalReadProtectedContent'); },
  get memory_mutation() { return t('team.approvalChangeMemory'); },
};

/**
 * 一条审批按类型的自适应说明：覆盖全部审批类型，不只写文件。
 * 说清「它要做什么」，用户不该靠猜工具名。
 */
export function approvalActionNote(request: ApprovalRequest): string {
  switch (request.action.actionType) {
    case 'write':
    case 'edit':
      return t('team.approvalWriteNote');
    case 'delete':
      return t('team.approvalDeleteNote');
    case 'exec':
      return t('team.approvalCommandNote');
    case 'crossWorkspace':
      return t('team.approvalOutsideWorkspaceNote');
    case 'sensitiveRead':
      return t('team.approvalProtectedReadNote');
    case 'network':
      return t('team.approvalNetworkNote');
    case 'read':
      return t('team.approvalReadNote');
    case 'memory_mutation':
      return t('team.approvalMemoryNote');
    default:
      return t('team.approvalContinueNote');
  }
}

/** 一条审批的风险提示（一句话，不堆术语）。 */
export function approvalRiskNote(request: ApprovalRequest): string | null {
  if (request.isProtectedPath) return t('team.approvalProtectedRisk');
  if (request.action.actionType === 'delete') return t('team.approvalDeleteRisk');
  if (request.action.actionType === 'exec') return t('team.approvalCommandRisk');
  if (request.isCrossWorkspace) return t('team.approvalOutsideWorkspaceRisk');
  return null;
}