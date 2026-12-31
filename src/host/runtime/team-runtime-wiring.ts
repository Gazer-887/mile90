import { t, translate } from '../../shared/i18n/index.js';
import { notFound, unsupported, validationError } from '../../core/errors.js';
import { TeamService } from '../../core/team-service.js';
import { planAddMembers } from '../../core/tools/team-tools.js';
import { createTeamWorkspaceManager, releaseWorkspaceForMemberDetailed } from '../team-workspace.js';
import type { DesktopTeamActions } from '../ipc-router.js';
import type {
  ApprovalRequest,
  TeamAddMemberInput,
  TeamEvent,
  TeamMember,
  TeamPendingApproval,
} from '../../shared/contracts.js';
import type { openRuntimeStorage } from './runtime-bootstrap.js';
import type { createAgentServices } from './ecosystem-runtime-wiring.js';
import type { createRuntimeSession } from './provider-runtime-wiring.js';

export function createTeamRuntime(
  base: ReturnType<typeof openRuntimeStorage>,
) {
  const { layout, storage, clock } = base;

  // ---- 团队（M4 切片 6 宿主装配） ----
  /*
   * 装配顺序是硬约束，改之前先看这三条：
   * 1. `TeamService` 先于 `createToolExecutor`：执行器的 `team` 必须是**真服务对象**
   *    （工具层按 `readBoardAs?` 是否存在决定私聊可见性，手写薄壳会静默丢掉这个能力）；
   *    服务构造只依赖存储与时钟，运行器是晚绑定（`attachRunner`）。
   * 2. `SessionService` 在工具执行器之后：`providerPort` 要拿到执行器才建得起来。
   * 3. 两边的钩子都在 `SessionService` 建好之后接（`attachTeamHooks` / `attachRunner`），
   *    这样「会话运行器 ↔ 团队服务」的循环依赖只在一处解开。
   */
  const teamEventListeners = new Set<(event: TeamEvent) => void>();
  /**
   * 副本管理器（切片 5）：
   * - `dataDir` 传**基础数据目录**而不是 `storage/`——默认副本根是「数据目录的父目录下
   *   `JiushililuTeamWorkspaces`」，传 storage 会把副本建到数据目录**里面**，与计划书 P0-2 相反；
   * - 构造期就会断言副本根不在数据目录内；真出问题（比如手改过 local-config）不该拦住整个应用启动，
   *   所以降级为 null：副本能力整体不可用、请求 share/branch 一律落 inherit 并留系统行，其余团队功能照常。
   */
  let teamWorkspaces: ReturnType<typeof createTeamWorkspaceManager> | null;
  try {
    teamWorkspaces = createTeamWorkspaceManager({
      dataDir: layout.baseDataDir,
      dbPath: layout.dbPath,
    });
  } catch {
    teamWorkspaces = null;
  }
  /**
   * kill 防丢活护栏的宿主侧缓存：
   * 清理钩子拒删（有未提交改动 / 无法确认干净）时记下原因与路径。
   * 为什么需要缓存：`TeamService.killMember` 的钩子签名只回 `string | null`（core 冻结），
   * warning 传不出来；宿主在钩子里截获，kill 的系统行补发与返回体都从这里取。
   * 内存态即可：副本保留是「当下要不要确认清理」的问题，重启后由用户按路径自行处置。
   */
  const retainedWorkspaces = new Map<string, { warning: string; workspacePath: string }>();
  const teamService = new TeamService({
    storage,
    clock,
    onEvent: (event) => {
      for (const listener of [...teamEventListeners]) {
        try {
          listener(event);
        } catch {
          // 单个订阅者报错不影响其他订阅者，更不能回滚已经成立的状态
        }
      }
      /**
       * 用量增量（`member.usage`）：`usage_records` 只有会话级写入，团队服务不逐 token 记账，
       * 所以这里在**轮次边界**（成员转 waiting/stopped/killed）取一次该成员的真实用量并补发。
       * 口径写清楚：粒度是「一轮一次」，不是逐 token 流式；数字全部来自 usage_records 聚合，
       * 不做任何估算或金额换算。
       */
      if (event.type !== 'member.state') return;
      const { member } = event;
      if (member.role === 'coordinator' || member.state === 'working') return;
      try {
        const usage = teamService
          .getStatus(member.teamId)
          .memberUsage.find((item) => item.memberId === member.id);
        if (!usage) return;
        for (const listener of [...teamEventListeners]) {
          try {
            listener({ type: 'member.usage', teamId: member.teamId, usage });
          } catch {
            // 同上：旁路通知失败不影响主流程
          }
        }
      } catch {
        // 用量是洞察项：取不到就不发，不能让它影响状态机
      }
    },
  });
  if (teamWorkspaces) {
    const manager = teamWorkspaces;
    teamService.setWorkspaceProvisionPort((input) => {
      /**
       * 显式护栏通电（verifier-2 #229 / #231②）：把协调工作区登记为「绝不可删」。
       * 在此之前这道护栏只有测试在调，生产路径全靠「inherit 模式早退」的隐含前提兜底；
       * 登记后即使有人手工把 mode 改成 share 而路径指向主副本，release 也会直接拒删。
       */
      manager.registerProtectedWorkspace(input.coordinatorWorkspaceRoot);
      return manager.provision(input);
    });
    /**
     * kill 清理钩子用 Detailed 变体（#231 P1-a）：拒删时把「为什么保留」带出来，
     * 宿主缓存进 `retainedWorkspaces`，kill 的系统行与返回体据此如实告知——
     * 「安全但沉默」不可交付：副本保留了、活没丢，用户必须看得到原因与路径。
     */
    teamService.setWorkspaceCleanupHook((member) => {
      if (member.workspaceMode !== 'inherit' && storage.getCollaborationStartForTeam(member.teamId)) {
        retainedWorkspaces.set(member.id, {
          workspacePath: member.workspacePath,
          warning: manager.precheckUncommitted(member.workspacePath).warning ??
            t('errors.teamRuntime.workspaceRetained'),
        });
        return null;
      }
      const detail = releaseWorkspaceForMemberDetailed(manager, member);
      if (detail.released === null && detail.warning !== null) {
        retainedWorkspaces.set(member.id, {
          warning: detail.warning,
          workspacePath: member.workspacePath,
        });
      } else {
        retainedWorkspaces.delete(member.id);
      }
      return detail.released;
    });
  }
  /**
   * 团队 IPC 的宿主实现（渲染层唯一入口）。
   *
   * 身份判据集中在两个私有函数里，全部 20 个方法都必须过它们：
   * - `actorOf`：把调用方会话换成真实成员身份（成员会话 → 花名册行；其余 → null=用户视角）；
   * - `assertTeamAccess`：成员会话只能伸手到自己的队，用户的会话不受限（但要队存在）。
   *
   * 为什么身份必须由宿主反查：`sender`/`spawnedByMemberId` 若由渲染层自报，
   * 任何成员会话都能自称协调员发帖、杀掉别人的帮手——判据一旦可自报就等于没有。
   */
  const actorOf = (actorSessionId?: string) => {
    if (!actorSessionId) return null;
    try {
      return teamService.resolveMemberContext(actorSessionId);
    } catch {
      return null;
    }
  };

  return {
    teamService, teamEventListeners, retainedWorkspaces, teamWorkspaces, actorOf,
  };
}

export function attachSessionServices(
  service: ReturnType<typeof createRuntimeSession>,
  team: ReturnType<typeof createTeamRuntime>,
  agents: ReturnType<typeof createAgentServices>,
  base: ReturnType<typeof openRuntimeStorage>,
) {
  const { teamService } = team;
  const { subagentService, memoryService } = agents;
  const { storage } = base;

  /**
   * 团队运行期接线（M4 切片 6）：
   * - `attachTeamHooks`：让成员会话在系统提示里知道「我是谁、往哪发、睡下怎么收尾」；
   * - `attachRunner`：团队服务的唤醒/插话/中止落到这个 SessionService 上；
   * - `recoverOnStartup`：启动即收敛「库里说在跑、实际没跑」的成员与定时器。
   * 三步都在同一个位置，顺序不可调换（巡检要用运行器判活）。
   */
  service.attachTeamHooks(teamService.asTurnHooks());
  teamService.attachRunner({
    ...service.createTeamRunner(),
    createSession: (input) => service.createSession(input),
    /**
     * 同步优先的适配器：精确选择走同步解析（`setMemberModel` 在同步上下文里要用它），
     * 只有模糊偏好（preference）才返回 Promise——那条路只在 `wakeMember` 的异步块里被 await。
     */
    resolveModel: (sessionId, choice, defaults, coordinatorModel) =>
      choice && 'preference' in choice
        ? service.resolveCollaborationChoice(sessionId, choice, defaults, coordinatorModel)
        : service.resolveCollaborationModel(sessionId, choice, defaults, coordinatorModel),
  });
  try {
    teamService.recoverOnStartup();
  } catch {
    // 巡检失败不该拦住启动：成员状态会在下一次发帖/唤醒时按事实自愈
  }
  service.attachSubagentHooks(subagentService.asTurnHooks());
  subagentService.attachRunner({
    ...service.createSubagentRunner(),
    resolveModel: (sessionId, choice) => service.resolveCollaborationModel(sessionId, choice),
  });
  try {
    subagentService.recoverOnStartup();
  } catch {
    // 巡检失败不阻断启动
  }
  service.attachMemoryHooks(memoryService.asTurnHooks());
  /**
   * 系统角色开关的启动恢复（`app_state` 持久化）。
   *
   * 为什么在启动时回放而不是每次读开关时现查：这两个开关是**内核构造期状态**
   * （`narratorEnabled` / `monitorEnabled`），只能在装配后、干活前设一次；
   * 运行中由 `setSystemMember` 直接调 setter，两处语义一致。
   * 缺省值来自契约（叙述者开、监哨关），读不到就保持默认，不猜。
   */
  for (const team of teamService.listTeams(false)) {
    const monitorSaved = storage.getAppState(`team.${team.id}.system.monitor`);
    if (typeof monitorSaved === 'boolean') {
      teamService.setMonitorEnabled(monitorSaved);
    }
    const narratorSaved = storage.getAppState(`team.${team.id}.system.narrator`);
    if (typeof narratorSaved === 'boolean') {
      const withSetter = teamService as unknown as {
        setNarratorEnabled?: (enabled: boolean) => void;
      };
      withSetter.setNarratorEnabled?.(narratorSaved);
    }
  }
}

export function createTeamIpc(
  team: ReturnType<typeof createTeamRuntime>,
  service: ReturnType<typeof createRuntimeSession>,
  agents: ReturnType<typeof createAgentServices>,
  base: ReturnType<typeof openRuntimeStorage>,
) {
  const { teamService, teamEventListeners, retainedWorkspaces, teamWorkspaces, actorOf } = team;
  const { collaboration } = agents;
  const { storage } = base;

  const assertTeamAccess = (teamId: string, actorSessionId?: string): void => {
    const team = teamService.getTeam(teamId);
    if (!team) throw notFound('Team', teamId);
    if (!actorSessionId) return;
    const actor = actorOf(actorSessionId);
    if (!actor || actor.teamId !== teamId) {
      throw validationError(t('errors.teamRuntime.accessDenied'));
    }
  };
  /** 队务动作（改只读/全队急停/解散/合并）：只有协调员（用户会话）能做。 */
  const assertCoordinatorLevel = (teamId: string, actorSessionId?: string): void => {
    assertTeamAccess(teamId, actorSessionId);
    if (!actorSessionId) return;
    const actor = actorOf(actorSessionId);
    if (!actor) return;
    if (actor.role !== 'coordinator') {
      throw validationError(t('errors.teamRuntime.requiresCoordinator'));
    }
  };
  /**
   * 全局资源（团队模板）的保护判据。
   *
   * 为什么模板也要判：`team_templates` 是**全局表**（没有 team_id 列），而一行模板
   * 就能定义成员的角色/模型/三开关/工作区模式——篡改模板等于给全队发一份可被施加的配置。
   * 「全局」不等于「谁都能改」：用户（协调员）能改，成员会话不能。
   * 这里不要求 teamId（模板与队无关），只要求「调用者不是成员」。
   */
  const assertNotMember = (actorSessionId: string | undefined, action: string): void => {
    if (!actorSessionId) return;
    const actor = actorOf(actorSessionId);
    if (!actor) return;
    if (actor.role !== 'coordinator') {
      throw validationError(
        t('errors.teamRuntime.memberTemplateDenied', { member: actor.memberName, action }),
      );
    }
  };
  /** 成员级动作：成员只能动自己拉起的帮手；协调员/用户不受限。 */
  const assertCanManageMember = (
    teamId: string,
    memberId: string,
    actorSessionId?: string,
  ): void => {
    assertTeamAccess(teamId, actorSessionId);
    if (!actorSessionId) return;
    const actor = actorOf(actorSessionId);
    if (!actor || actor.role === 'coordinator') return;
    const target = teamService.getStatus(teamId).members.find((item) => item.id === memberId);
    if (!target) throw notFound('TeamMember', memberId);
    if (target.spawnedByMemberId !== actor.memberId) {
      throw validationError(
        t('errors.teamRuntime.helperScope', { member: actor.memberName, target: target.name }),
      );
    }
  };
  /**
   * ---- 成员审批上浮（board #208 P0-2，协调员派工方案 1）----
   *
   * 问题：成员的轮次由团队服务内部发起，ask 档下审批登记在**成员会话**上；
   * 而界面只订阅当前（协调会话）的事件，于是用户既看不到也答不了，只能等 120 秒超时失败。
   * 这违背计划决策 6「高危审批直达」。
   *
   * 做法（不改存储、不加表列，符合 #213 约束）：
   * - 给每个**成员会话**挂一个 `service.subscribe`，把 `approval.requested` /
   *   `approval.resolved` 转成 `TeamEvent.approval` 推给渲染层；
   * - 作答仍走既有 `respondApproval`：渲染层回传成员会话 id + approvalId，
   *   `SessionService.submitInteractiveApproval` 自己校验两者绑定关系
   *   （它按 `pending.request.sessionId` 比对，**跨会话提交会被拒**，所以必须原样带成员会话 id）。
   *
   * 为什么必须靠订阅而不是轮询：审批是**一次性等待点**，超时就失败；
   * 轮询间隔一旦比用户反应慢，就会出现「卡片刚出现就已超时」的假象。
   *
   * 生命周期：成员会话可能被 kill/解散，所以挂监听时要记下退订函数，
   * 并在队解散 / runtime dispose 时统一摘除——否则留着监听会在已销毁会话上白跑，
   * 更糟的是把已终止成员的审批事件重新推给界面（幽灵卡片）。
   */
  const approvalWatchDisposers: Array<() => void> = [];
  const memberApprovalUnsubs = new Map<string, () => void>();
  /**
   * 退订表要能被 `dispose()` 摘掉，而 dispose 是实例方法（拿不到这里的局部变量）。
   * 用工厂里注册的清理函数把它送出去——这是唯一一处把 create() 的局部状态
   * 交给实例的地方，理由是「监听泄漏」比「多一个可清理槽位」危险得多
   * （泄漏的监听会在 storage 关闭后继续推幽灵审批卡片）。
   */
  approvalWatchDisposers.push(() => {
    for (const unsub of memberApprovalUnsubs.values()) {
      try {
        unsub();
      } catch {
        // 单个退订失败不影响其余
      }
    }
    memberApprovalUnsubs.clear();
    knownApprovals.clear();
  });
  /**
   * 队员会话 id → 花名册行。用于把审批事件补上 teamId / memberId / 成员名
   * （`RunEvent` 里只有 sessionId，界面需要「谁在等我」）。
   */
  const findMemberBySession = (sessionId: string) => {
    // 用 teamService 的解析口：它已处理「成员会话 → 队 → 花名册行」的映射与归档过滤
    const context = (() => {
      try {
        return teamService.resolveMemberContext(sessionId);
      } catch {
        return null;
      }
    })();
    if (!context) return null;
    const team = teamService.getTeam(context.teamId);
    if (!team) return null;
    const member = teamService
      .getStatus(context.teamId)
      .members.find((item) => item.sessionId === sessionId);
    return member ? { teamId: context.teamId, member } : null;
  };
  const toPendingApproval = (
    sessionId: string,
    request: ApprovalRequest,
    state: 'pending' | 'resolved' | 'timedOut',
    decision: 'approved' | 'denied' | null,
  ): TeamPendingApproval | null => {
    const found = findMemberBySession(sessionId);
    if (!found) return null;
    return {
      teamId: found.teamId,
      memberId: found.member.id,
      memberName: found.member.name,
      sessionId,
      approvalId: request.id,
      toolName: request.action.toolName,
      actionType: request.action.actionType,
      summary: request.summary,
      consequence: request.consequence,
      isProtectedPath: request.isProtectedPath,
      isCrossWorkspace: request.isCrossWorkspace,
      sendsToModel: request.sendsToModel,
      requestedAt: request.requestedAt,
      expiresAt: request.expiresAt,
      state,
      decision,
    };
  };
  /**
   * 已 resolve 的审批：`approval.resolved` 的载荷是审计行，里面没有完整 request，
   * 所以用 approvalId 在「已知 pending」表里回查——这是**内存里的短期映射**，
   * 只为把「谁在等我」补全，不承担持久化职责（真源仍是 approval_audits）。
   */
  const knownApprovals = new Map<string, ApprovalRequest>();
  const emitTeamApproval = (approval: TeamPendingApproval): void => {
    for (const listener of [...teamEventListeners]) {
      try {
        listener({ type: 'approval', teamId: approval.teamId, approval });
      } catch {
        // 单个订阅者报错不影响其他订阅者
      }
    }
  };
  const watchMemberApprovals = (sessionId: string): void => {
    if (memberApprovalUnsubs.has(sessionId)) return;
    const unsub = service.subscribe(sessionId, (event) => {
      if (event.type === 'approval.requested') {
        const request = (event.payload as { request: ApprovalRequest }).request;
        knownApprovals.set(request.id, request);
        const pending = toPendingApproval(sessionId, request, 'pending', null);
        if (pending) emitTeamApproval(pending);
        return;
      }
      if (event.type === 'approval.resolved') {
        const audit = (event.payload as { audit: { approvalId?: string; decision?: string } })
          .audit;
        const approvalId = audit?.approvalId ?? null;
        if (!approvalId) return;
        const request = knownApprovals.get(approvalId);
        knownApprovals.delete(approvalId);
        if (!request) return;
        /**
         * 三种终态都要推：
         * - approved / denied = 用户答了；
         * - timedOut 在 resolved 事件里体现为 decision='timedOut'（界面文案要说人话）。
         * 界面据此把卡片转结果态或移除；不推会让卡片永远停在「等你批准」。
         */
        const decision =
          audit.decision === 'approved' || audit.decision === 'denied'
            ? audit.decision
            : null;
        const state: 'resolved' | 'timedOut' =
          audit.decision === 'timedOut' ? 'timedOut' : 'resolved';
        const settled = toPendingApproval(sessionId, request, state, decision);
        if (settled) emitTeamApproval(settled);
      }
    });
    memberApprovalUnsubs.set(sessionId, unsub);
  };
  const unwatchMemberApprovals = (sessionId: string): void => {
    const unsub = memberApprovalUnsubs.get(sessionId);
    if (!unsub) return;
    try {
      unsub();
    } catch {
      // 退订失败不影响后续清理
    }
    memberApprovalUnsubs.delete(sessionId);
    /**
     * 顺手清掉该会话滞留在 knownApprovals 里的未决审批（verifier-2 #297 P2②）：
     * 成员被 kill/解散后监听已摘，它的 resolved 事件不会再被消费，对应条目会留到
     * dispose 才清。量级虽小（个位数），但「摘监听」与「清缓存」本就该同一步完成，
     * 不留半截状态。按 request.sessionId 精确匹配，不误删别的会话的条目。
     */
    for (const [approvalId, request] of [...knownApprovals]) {
      if (request.sessionId === sessionId) knownApprovals.delete(approvalId);
    }
  };
  /** 给当前所有在册成员挂监听（建队 / 拉员 / 启动巡检后调用）。 */
  const syncMemberApprovalWatchers = (): void => {
    const live = new Set<string>();
    for (const team of teamService.listTeams(false)) {
      for (const member of teamService.getStatus(team.id).members) {
        if (member.role === 'coordinator') continue;
        if (member.state === 'killed') continue;
        live.add(member.sessionId);
        watchMemberApprovals(member.sessionId);
      }
    }
    // 摘掉已经没有队籍的监听（kill / 解散 / 归档后不该再推幽灵卡片）
    for (const sessionId of [...memberApprovalUnsubs.keys()]) {
      if (!live.has(sessionId)) unwatchMemberApprovals(sessionId);
    }
  };
  syncMemberApprovalWatchers();
  /**
   * 拉员是异步的（建会话、入册、唤醒），新成员的监听要靠这条旁路补挂：
   * `member.state` 事件覆盖「入册 / 唤醒 / 睡下 / 终止」全部状态迁移，
   * 每次迁移都做一次幂等同步，最迟在成员第一次进入 working 时挂上。
   */
  teamEventListeners.add((event) => {
    if (event.type === 'member.state' || event.type === 'team.archived') {
      syncMemberApprovalWatchers();
    }
  });
  const teamIpc: DesktopTeamActions = {
    create: (input) => {
      const team = teamService.createTeam(input);
      syncMemberApprovalWatchers();
      return team;
    },
    collaborationCatalog: (input) => collaboration.catalog(input),
    collaborationStart: async (input) => {
      const result = await teamService.collaborationStart(input);
      syncMemberApprovalWatchers();
      return result;
    },
    rosterDraft: (teamId, actorSessionId) => {
      assertTeamAccess(teamId, actorSessionId);
      assertNotMember(actorSessionId, t('errors.teamRuntime.actionRead'));
      return teamService.draftTeamRoster(teamId);
    },
    // 升格：草稿纯读、落地写档案并回填席位引用；两者的所有权判定都走团队访问检查。
    memberPromoteDraft: (memberId, actorSessionId) => {
      const teamId = teamService.findTeamIdByMember(memberId);
      if (!teamId) throw notFound('TeamMember', memberId);
      assertTeamAccess(teamId, actorSessionId);
      return teamService.buildMemberPromoteDraft(memberId);
    },
    memberPromote: (draft, actorSessionId) => {
      // 不采信渲染层给的 teamId：按 memberId 反查真队再判权限，
      // 否则拿 A 队的身份可以写 B 队的成员。
      const teamId = teamService.findTeamIdByMember(draft.memberId);
      if (!teamId) throw notFound('TeamMember', draft.memberId);
      if (teamId !== draft.teamId) throw validationError(t('errors.teamRuntime.memberMismatch'));
      assertTeamAccess(teamId, actorSessionId);
      return teamService.promoteMemberToProfile(draft);
    },
    templateDelete: (id, actorSessionId) => {
      assertNotMember(actorSessionId, t('errors.teamRuntime.actionDelete'));
      return storage.deleteTeamTemplate(id);
    },
    assertReadyForSession: (sessionId) => teamService.assertReadyForSession(sessionId),

    list: (input) => {
      /**
       * 队列表是**全局视图**：成员会话只能看到自己的队（否则等于给成员一份
       * 「这台机器上还有哪些队」的地图，跨队探测面白送）。
       * 用户视角（无 actorSessionId 或非成员会话）看全量，设置页的历史回溯需要它。
       */
      const actorSessionId = input?.actorSessionId;
      if (actorSessionId) {
        const actor = actorOf(actorSessionId);
        if (actor && actor.role !== 'coordinator') {
          const own = teamService.getTeam(actor.teamId);
          return own ? [own] : [];
        }
      }
      return teamService.listTeams(input?.includeArchived === true);
    },

    getBySession: (sessionId, actorSessionId) => {
      /**
       * 归属（P2-d）：`actorSessionId` 有值时，只能查「自己」——自己的会话，或自己队里的成员会话。
       * 为什么要这层：任意 sessionId 直查会让任何窗口都能探测「这个会话属于哪个队」，
       * 只读且返回 null 兜底，风险低但仍是配置面探测面。
       */
      if (actorSessionId) {
        const actor = actorOf(actorSessionId);
        if (actor) {
          const target = teamService.getTeam(actor.teamId);
          const allowed =
            sessionId === actorSessionId ||
            (target !== null &&
              teamService
                .getStatus(target.id)
                .members.some((member) => member.sessionId === sessionId));
          if (!allowed) {
            throw validationError(t('errors.teamRuntime.teamQueryScope'));
          }
        } else if (sessionId !== actorSessionId) {
          // 非成员会话（用户）：允许按会话查队，但查询目标必须就是它自己
          throw validationError(t('errors.teamRuntime.teamQuerySession'));
        }
      }
      const direct = teamService.getTeamByCoordinatorSession(sessionId);
      if (direct) return direct;
      // 成员子会话：先认身份再找队（归档队的成员一律 null，界面按「无队」处理）
      const context = actorOf(sessionId);
      return context ? teamService.getTeam(context.teamId) : null;
    },

    status: (teamId, actorSessionId) => {
      assertTeamAccess(teamId, actorSessionId);
      return teamService.getStatus(teamId);
    },

    addMember: async (input) => {
      const team = teamService.getTeam(input.teamId);
      if (!team) throw notFound('Team', input.teamId);
      assertTeamAccess(input.teamId, input.actorSessionId);
      /**
       * 施动者血缘：成员自己拉帮手时记它，用户（协调员）直接拉则留空。
       * 漏传的后果不是「谁都能杀」，而是「谁都管不了」（fail-closed），
       * 但自拉帮手这个能力就废了——所以这里按调用上下文如实填。
       */
      const actor = actorOf(input.actorSessionId);
      const spawnedByMemberId =
        actor && actor.role !== 'coordinator' && actor.teamId === input.teamId
          ? actor.memberId
          : null;

      const base = {
        teamId: input.teamId,
        role: input.role ?? 'executor',
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
        ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
        ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
        ...(input.duty !== undefined ? { duty: input.duty } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.forkMemberId !== undefined ? { forkMemberId: input.forkMemberId } : {}),
        ...(input.workspaceMode !== undefined ? { workspaceMode: input.workspaceMode } : {}),
        ...(input.enableWrite !== undefined ? { enableWrite: input.enableWrite } : {}),
        ...(input.enableMcp !== undefined ? { enableMcp: input.enableMcp } : {}),
        ...(input.enableSubagent !== undefined ? { enableSubagent: input.enableSubagent } : {}),
        ...(input.channels !== undefined ? { channels: input.channels } : {}),
        spawnedByMemberId,
      } satisfies Omit<TeamAddMemberInput, 'name' | 'brief' | 'n' | 'tasks'>;

      /**
       * 批量语法（n/tasks）在宿主展开：复用工具层的 `planAddMembers`，
       * 两处命名口径（`<name>-1..-k`、n 与 tasks 互斥）才不会漂移成两种行为。
       */
      const batch = input.n !== undefined || input.tasks !== undefined;
      const items = batch
        ? planAddMembers({
            name: input.name,
            ...(input.brief ? { brief: input.brief } : {}),
            ...(input.n !== undefined ? { n: input.n } : {}),
            ...(input.tasks !== undefined ? { tasks: input.tasks } : {}),
          })
        : [{ name: input.name, brief: input.brief }];

      const created: TeamMember[] = [];
      const failures: string[] = [];
      for (const item of items) {
        try {
          created.push(await teamService.addMember({ ...base, ...item }));
        } catch (err) {
          failures.push(`${item.name}（${err instanceof Error ? err.message : String(err)}）`);
        }
      }
      if (created.length === 0) {
        throw validationError(t('errors.teamRuntime.recruitFailed', { details: failures.join(t('errors.teamRuntime.detailSeparator')) }));
      }
      /**
       * 新成员的审批监听必须在这里补挂（不能只靠 `member.state` 事件）：
       * `addMember` 在 autoWake=false 时**不产生状态迁移**（不唤醒就不 emit），
       * 靠事件补挂会漏掉这类成员——而「拉进来但还没开工」正是审批最容易漏的窗口。
       */
      syncMemberApprovalWatchers();
      return created;
    },

    setMemberModel: (input, actorSessionId) => {
      assertCanManageMember(input.teamId, input.memberId, actorSessionId);
      return teamService.setMemberModel(input);
    },

    killMember: async (input, actorSessionId) => {
      // 按施动会话判所有权：null → 服务按用户权限放行（非团队会话即用户操作）
      const outcome = teamService.killMemberAs(actorSessionId ?? '', input);
      const member = teamService
        .getStatus(input.teamId)
        .members.find((item) => item.id === input.memberId);
      if (!member) throw notFound('TeamMember', input.memberId);
      if (!outcome.killed && member.state !== 'killed') {
        throw validationError(t('errors.teamRuntime.memberNotTerminated', { member: outcome.memberName }));
      }
      /**
       * kill 确认缝：有未提交改动时默认保留成员副本，待用户显式确认后再清理：
       * 防丢活护栏拒删时，服务自己的系统行只写「已永久终止」——「安全但沉默」不可交付。
       * 这里把保留原因与副本路径补进系统行（e2e 硬断言），并随返回体交给界面弹确认。
       * 措辞口径（verifier-2 P2-a）：删除是后台任务，说「清理已发起」不说「已清理」。
       */
      const retained = retainedWorkspaces.get(input.memberId) ?? null;
      if (outcome.killed) {
        if (retained) {
          teamService.postMessage({
            teamId: input.teamId,
            sender: 'system',
            text: translate('zh-CN', 'errors.teamRuntime.memberWorktreeRetained', {
              member: member.name,
              warning: retained.warning,
              path: retained.workspacePath,
            }),
          });
        } else if (outcome.releasedWorkspace) {
          teamService.postMessage({
            teamId: input.teamId,
            sender: 'system',
            text: translate('zh-CN', 'errors.teamRuntime.memberCleanupStarted', {
              member: member.name,
              path: outcome.releasedWorkspace,
            }),
          });
        }
      }
      // 条数从预检取（warning 可能来自 fail-closed 探测失败，此时条数为 0 但警示仍在）
      let uncommittedCount = 0;
      if (retained && teamWorkspaces) {
        try {
          uncommittedCount = teamWorkspaces.precheckUncommitted(retained.workspacePath).dirtyCount;
        } catch {
          uncommittedCount = 0;
        }
      }
      return {
        member,
        workspaceWarning: retained?.warning ?? null,
        uncommittedCount,
      };
    },

    releaseWorkspace: async (input, actorSessionId) => {
      // 与 kill 同一套所有权判据：成员只能清自己拉起的帮手
      assertCanManageMember(input.teamId, input.memberId, actorSessionId);
      const member = teamService
        .getStatus(input.teamId)
        .members.find((item) => item.id === input.memberId);
      if (!member) throw notFound('TeamMember', input.memberId);
      if (!teamWorkspaces || member.workspaceMode === 'inherit') {
        retainedWorkspaces.delete(input.memberId);
        return { released: null, message: t('errors.teamRuntime.memberNoWorktree') };
      }
      const releaseInput = {
        teamId: member.teamId,
        memberName: member.name,
        workspaceMode: member.workspaceMode,
        workspacePath: member.workspacePath,
      };
      if (member.state === 'working' || service.createTeamRunner().isRunning(member.sessionId)) {
        throw validationError(t('errors.teamRuntime.memberStillRunning'));
      }
      if (input.force) {
        // 用户已确认放弃未提交改动：无条件清理（仍过根内/隔离/受保护三道校验）
        const released = await teamWorkspaces.release(releaseInput);
        retainedWorkspaces.delete(input.memberId);
        const message = released
          ? t('errors.teamRuntime.cleanupConfirmed', { path: released })
          : t('errors.teamRuntime.cleanupUnavailable');
        storage.appendTeamMessage({ teamId: input.teamId, sender: 'system', kind: 'system', text: message });
        return { released, message };
      }
      if (storage.getCollaborationStartForTeam(input.teamId)) {
        return { released: null, message: t('errors.teamRuntime.cleanupRetained') };
      }
      // 未确认：仍走防丢活护栏，有活就不删，如实返回原因
      const outcome = await teamWorkspaces.releaseGuarded(releaseInput);
      if (outcome.released !== null) retainedWorkspaces.delete(input.memberId);
      return { released: outcome.released, message: outcome.message };
    },

    stopMember: (input, actorSessionId) => {
      assertCanManageMember(input.teamId, input.memberId, actorSessionId);
      teamService.stopMember(input);
      return { stopped: true };
    },

    stopAll: (teamId, actorSessionId) => {
      assertCoordinatorLevel(teamId, actorSessionId);
      return teamService.stopAll(teamId);
    },

    resumeAll: (teamId, actorSessionId) => {
      assertCoordinatorLevel(teamId, actorSessionId);
      return teamService.resumeStopped(teamId);
    },

    setReadonly: (input, actorSessionId) => {
      assertCoordinatorLevel(input.teamId, actorSessionId);
      return teamService.setTeamReadonly(input.teamId, input.readonly);
    },

    disband: (input, actorSessionId) => {
      assertCoordinatorLevel(input.teamId, actorSessionId);
      return teamService.disbandTeam(input.teamId);
    },

    mergeBranch: async (input, actorSessionId) => {
      assertCoordinatorLevel(input.teamId, actorSessionId);
      if (!teamWorkspaces) {
        return {
          merged: false,
          message: t('errors.teamRuntime.mergeUnavailable'),
        };
      }
      const team = teamService.getTeam(input.teamId);
      if (!team) throw notFound('Team', input.teamId);
      const member = teamService
        .getStatus(input.teamId)
        .members.find((item) => item.id === input.memberId);
      if (!member) throw notFound('TeamMember', input.memberId);
      const coordinator = storage.getSession(team.coordinatorSessionId);
      if (!coordinator) throw notFound('Session', team.coordinatorSessionId);
      // 合并只在本地做（永不 push）：目标固定是协调会话的主副本。
      const result = await Promise.resolve(
        teamWorkspaces.mergeBranch({
          teamId: team.id,
          memberName: member.name,
          workspaceMode: member.workspaceMode,
          memberWorkspacePath: member.workspacePath,
          mainWorkspaceRoot: coordinator.workspaceRoot,
        }),
      );
      teamService.postMessage({
        teamId: team.id,
        sender: 'system',
        text: result.merged
          ? `@coordinator ${result.message}`
          : translate('zh-CN', 'errors.teamRuntime.mergeCoordinatorWarning', {
            member: member.name,
            message: result.message,
          }),
      });
      return result;
    },

    post: (input) => {
      assertTeamAccess(input.teamId, input.actorSessionId);
      const actor = actorOf(input.actorSessionId);
      /**
       * 发帖者身份校正（两道）：
       * - 成员会话：必须用自己的花名册名（自报别人的名字 = 冒充）；
       * - 用户会话（非成员）：只允许 coordinator/user——否则用户能伪装成某个成员发帖，
       *   把 wake 路由与「谁说的」一并污染。
       */
      const expected = actor ? actor.memberName : null;
      const declared = input.sender.trim();
      if (expected !== null) {
        if (declared !== expected) {
          throw validationError(
            t('errors.teamRuntime.senderMemberMismatch', { expected, declared }),
          );
        }
      } else if (declared !== 'coordinator' && declared !== 'user') {
        throw validationError(
          t('errors.teamRuntime.senderUserMismatch', { declared }),
        );
      }
      return teamService.postMessage({
        teamId: input.teamId,
        sender: declared,
        text: input.text,
        ...(input.channel !== undefined ? { channel: input.channel } : {}),
        ...(input.dmTo !== undefined ? { dmTo: input.dmTo } : {}),
      });
    },

    read: (input, actorSessionId) => {
      assertTeamAccess(input.teamId, actorSessionId);
      if (input.status === true) {
        return teamService.getStatus(input.teamId);
      }
      const viewer = actorOf(actorSessionId);
      // 用户视角（viewer=null）不裁剪私聊；成员视角按 canViewMessage 口径过滤。
      return teamService.readBoardAs(viewer, input);
    },

    createChannel: (input, actorSessionId) => {
      assertCoordinatorLevel(input.teamId, actorSessionId);
      const actor = actorOf(actorSessionId);
      return teamService.createChannel({
        teamId: input.teamId,
        name: input.name,
        members: input.members ?? [],
        createdBy: actor?.memberName ?? 'coordinator',
      });
    },

    listChannels: (teamId, actorSessionId) => {
      assertTeamAccess(teamId, actorSessionId);
      return teamService.listChannels(teamId);
    },

    getView: (teamId, actorSessionId) => {
      assertTeamAccess(teamId, actorSessionId);
      return teamService.getView(teamId);
    },

    templateList: (includeArchived, actorSessionId) => {
      // 读也要判：模板内容暴露了「队伍平时怎么配人」，成员会话不该拿到全量配置面。
      assertNotMember(actorSessionId, t('errors.teamRuntime.actionRead'));
      return storage.listTeamTemplates(includeArchived === true);
    },

    templateSave: (input, actorSessionId) => {
      assertNotMember(actorSessionId, t('errors.teamRuntime.actionSave'));
      return collaboration.saveTeam(input);
    },

    templateArchive: (input, actorSessionId) => {
      assertNotMember(actorSessionId, t('errors.teamRuntime.actionArchive'));
      return storage.archiveTeamTemplate(input.templateId, input.archived !== false);
    },

    setSystemMember: (input, actorSessionId) => {
      assertCoordinatorLevel(input.teamId, actorSessionId);
      /**
       * 系统角色开关（叙述者/监哨）。
       *
       * 两个内核开关都是**进程级全局**（内核里没有按队的 Map，见 core-kernel #112）：
       * 本批只有一个前台团队在跑，`teamId` 的实际用途是 ①归属校验，②app_state 的键分段。
       * 这个「全局生效、按键存档」的口径写在这里，避免后人误以为已经按队隔离。
       *
       * 真源读取用内核的 `getSystemRoleSwitches()`：界面与服务的值必须是同一个来源，
       * 否则会漂成「界面显示开、服务实际关」。内核未提供该方法时按返回值自述，
       * 不臆造一个「成功」。
       */
      if (input.role === 'monitor') {
        teamService.setMonitorEnabled(input.enabled);
      } else {
        const withNarrator = teamService as unknown as {
          setNarratorEnabled?: (enabled: boolean) => void;
        };
        if (typeof withNarrator.setNarratorEnabled !== 'function') {
          // 旧内核：如实报「未提供」，但把用户的选择记下来（升级后启动回放即生效）
          storage.setAppState(`team.${input.teamId}.system.${input.role}`, input.enabled);
          throw unsupported(
            t('errors.teamRuntime.narratorUnavailable'),
          );
        }
        withNarrator.setNarratorEnabled(input.enabled);
      }
      storage.setAppState(`team.${input.teamId}.system.${input.role}`, input.enabled);
      // 以内核真源为准返回（不是回显入参）：万一内核拒绝/夹带，界面立刻能看到真实状态。
      const withSwitches = teamService as unknown as {
        getSystemRoleSwitches?: () => { narrator: boolean; monitor: boolean };
      };
      const switches = withSwitches.getSystemRoleSwitches?.();
      return {
        role: input.role,
        enabled: switches ? switches[input.role] : input.enabled,
      };
    },

    subscribe: (listener) => {
      teamEventListeners.add(listener);
      return () => {
        teamEventListeners.delete(listener);
      };
    },

    listPendingApprovals: (teamId, actorSessionId) => {
      assertTeamAccess(teamId, actorSessionId);
      /**
       * 聚合该团队全部成员会话的待决审批（#213：不加表、不加列）。
       *
       * 真源是 `approval_audits` 里 decision='pending' 的行（`requestAndAuditApproval`
       * 在挂起等待前就落库），而不是 `service.listPendingApprovals`——后者只覆盖
       * **交互式**审批（pendingInteractiveApprovals 内存表）；成员轮次的审批走
       * requestAndAuditApproval + ApprovalPort 挂起，**不在那张内存表里**，
       * 只查它会把成员待决项全部漏掉（本用例第一版就栽在这）。
       *
       * 为什么要「聚合」而不是让界面逐个成员问：成员数可到十几，
       * 逐个 IPC 会让「有没有人等我」变成 N 次往返，而这是个需要频繁判定的状态
       * （胶囊上的提示点要实时）。一次拿全，界面按 teamId 缓一份即可。
       */
      const approvals: TeamPendingApproval[] = [];
      for (const member of teamService.getStatus(teamId).members) {
        if (member.role === 'coordinator') continue;
        if (member.state === 'killed') continue;
        const found = findMemberBySession(member.sessionId);
        if (!found) continue;
        // 专用查询把 decision='pending' 过滤下推到 SQL（verifier-2 #297 P2① /
        // data-layer #300）：不再全量拉回该会话的历史审计行再内存滤，长会话下
        // 周期聚合是 O(待决) 而非 O(全历史)。不动表结构（#213）。
        for (const audit of storage.listPendingApprovalAudits(member.sessionId)) {
          // 优先用事件期存下的完整 request（带后果/风险标记/到期时间）；
          // 进程重启后内存表为空，退回审计行重建（缺的字段如实给保守缺省，不编造）。
          const request = knownApprovals.get(audit.approvalId);
          approvals.push({
            teamId: found.teamId,
            memberId: found.member.id,
            memberName: found.member.name,
            sessionId: member.sessionId,
            approvalId: audit.approvalId,
            toolName: audit.toolName,
            actionType: audit.actionType,
            summary: audit.summary,
            consequence: request?.consequence ?? '',
            isProtectedPath: request?.isProtectedPath ?? false,
            isCrossWorkspace: request?.isCrossWorkspace ?? false,
            sendsToModel: request?.sendsToModel ?? false,
            requestedAt: audit.requestedAt,
            expiresAt: request?.expiresAt ?? audit.requestedAt,
            state: 'pending',
            decision: null,
          });
        }
      }
      // 最急的排前面：主界面只需要看第一条，列表按请求时间正序（老的先答）
      approvals.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
      return approvals;
    },
  };

  return {
    approvalWatchDisposers, teamIpc,
  };
}
