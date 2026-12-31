import { t } from '../../shared/i18n/index.js';
import { unsupported, validationError } from '../../core/errors.js';
import type { TeamEvent } from '../../shared/contracts.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  collaborationCatalogSchema,
  collaborationStartSchema,
  teamAddMemberInputSchema,
  teamCreateChannelInputSchema,
  teamCreateInputSchema,
  teamGetBySessionInputSchema,
  teamIdInputSchema,
  teamListInputSchema,
  teamMemberActionInputSchema,
  teamMemberPromoteDraftInputSchema,
  teamMemberPromoteInputSchema,
  teamPostInputSchema,
  teamReadInputSchema,
  teamReleaseWorkspaceInputSchema,
  teamSetMemberModelInputSchema,
  teamSetReadonlyInputSchema,
  teamSetSystemMemberInputSchema,
  teamTemplateArchiveInputSchema,
  teamTemplateDeleteSchema,
  teamTemplateListInputSchema,
  teamTemplateSaveInputSchema,
} from '../ipc-schemas.js';
import type { DesktopTeamActions, RegisterDesktopIpcOptions } from '../ipc-router.js';
import { createEventPump, type EventPumpLifecycle } from './event-pump.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

/**
 * 团队 IPC（M4 切片 6）：IPC 只是门面，全部业务口径在 TeamService。
 *
 * 身份口径（安全关键）：
 * - `actorSessionId` 是**唯一**的施动者来源；服务层据此反查花名册得到真实成员名。
 *   渲染层传不了 `sender` / `spawnedByMemberId`——自报身份等于没有身份。
 * - `getBySession` / `status` / `read` / `getView` 这类读取按调用方会话判定：
 *   团队之外的会话只能读自己协调的团队（或它的成员会话），否则拒绝。
 *
 * 事件广播（照 `message.delta` 先例）：**只在内存里**转发，不落库；节流与投递窗口由
 * 事件泵（`./event-pump.js`）负责，宿主不该知道有几个窗口。
 */
export function registerTeamHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  options: RegisterDesktopIpcOptions,
): EventPumpLifecycle {
  /**
   * 团队能力缺省 = UNSUPPORTED。
   *
   * 为什么不返回空数组/null：渲染层拿到空数据会显示「队伍里没有人」，用户以为团队没了；
   * 报 UNSUPPORTED 能让界面如实说「当前宿主未提供团队能力」，两者是完全不同的产品事实。
   */
  const requireTeam = (): DesktopTeamActions => {
    if (!options.team) {
      throw unsupported(t('errors.ipcHost.teamService'));
    }
    return options.team;
  };

  const pump = createEventPump<TeamEvent>({
    channel: IPC_CHANNELS.TEAM_EVENT,
    getWindowWebContents: options.getWindowWebContents,
    source: options.team,
  });

  registerHandler(IPC_CHANNELS.TEAM_SUBSCRIBE, (wc) => {
    requireTeam();
    pump.subscribeWindow(wc.id);
    return { subscribed: true };
  });

  registerHandler(IPC_CHANNELS.TEAM_UNSUBSCRIBE, (wc) => {
    pump.cleanupWindow(wc.id);
    return { subscribed: false };
  });

  registerHandler(IPC_CHANNELS.TEAM_CREATE, async (_wc, raw) => {
    const input = parseWithSchema(teamCreateInputSchema, raw);
    const host = requireTeam();
    if (input.templateId && host.collaborationStart) {
      const result = await host.collaborationStart({
        requestId: crypto.randomUUID(),
        sessionId: input.coordinatorSessionId,
        selection: { kind: 'team', title: input.title, templateId: input.templateId },
      });
      if (result.status !== 'ready' || result.team === null) {
        throw validationError(result.error ?? t('errors.ipcHost.teamNotReady'));
      }
      if (input.teamReadonly !== undefined && result.team.teamReadonly !== input.teamReadonly) {
        return host.setReadonly(
          { teamId: result.team.id, readonly: input.teamReadonly },
          input.coordinatorSessionId,
        );
      }
      return result.team;
    }
    return host.create(input);
  });

  registerHandler(IPC_CHANNELS.TEAM_LIST, (_wc, raw) => {
    const input = parseWithSchema(teamListInputSchema, raw);
    return requireTeam().list(input);
  });

  registerHandler(IPC_CHANNELS.TEAM_GET_BY_SESSION, (_wc, raw) => {
    const input = parseWithSchema(teamGetBySessionInputSchema, raw);
    return requireTeam().getBySession(input.sessionId, input.actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_STATUS, (_wc, raw) => {
    const input = parseWithSchema(teamIdInputSchema, raw);
    return requireTeam().status(input.teamId, input.actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_ADD_MEMBER, async (_wc, raw) => {
    const input = parseWithSchema(teamAddMemberInputSchema, raw);
    return requireTeam().addMember(input);
  });

  registerHandler(IPC_CHANNELS.TEAM_SET_MEMBER_MODEL, (_wc, raw) => {
    const input = parseWithSchema(teamSetMemberModelInputSchema, raw);
    const { actorSessionId, ...payload } = input;
    return requireTeam().setMemberModel(payload, actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_KILL_MEMBER, (_wc, raw) => {
    const input = parseWithSchema(teamMemberActionInputSchema, raw);
    // 施动者如实传：IPC 路径不能走无施动者的 killMember（否则「只能管自己拉的帮手」形同虚设）
    return requireTeam().killMember(
      { teamId: input.teamId, memberId: input.memberId },
      input.actorSessionId,
    );
  });

  registerHandler(IPC_CHANNELS.TEAM_RELEASE_WORKSPACE, (_wc, raw) => {
    const input = parseWithSchema(teamReleaseWorkspaceInputSchema, raw);
    return requireTeam().releaseWorkspace(
      { teamId: input.teamId, memberId: input.memberId, force: input.force },
      input.actorSessionId,
    );
  });

  registerHandler(IPC_CHANNELS.TEAM_STOP_MEMBER, (_wc, raw) => {
    const input = parseWithSchema(teamMemberActionInputSchema, raw);
    return requireTeam().stopMember(
      { teamId: input.teamId, memberId: input.memberId },
      input.actorSessionId,
    );
  });

  registerHandler(IPC_CHANNELS.TEAM_STOP_ALL, (_wc, raw) => {
    const input = parseWithSchema(teamIdInputSchema, raw);
    return requireTeam().stopAll(input.teamId, input.actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_RESUME_ALL, (_wc, raw) => {
    const input = parseWithSchema(teamIdInputSchema, raw);
    return requireTeam().resumeAll(input.teamId, input.actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_SET_READONLY, (_wc, raw) => {
    const input = parseWithSchema(teamSetReadonlyInputSchema, raw);
    return requireTeam().setReadonly(
      { teamId: input.teamId, readonly: input.readonly },
      input.actorSessionId,
    );
  });

  registerHandler(IPC_CHANNELS.TEAM_SET_SYSTEM_MEMBER, (_wc, raw) => {
    const input = parseWithSchema(teamSetSystemMemberInputSchema, raw);
    return requireTeam().setSystemMember(
      { teamId: input.teamId, role: input.role, enabled: input.enabled },
      input.actorSessionId,
    );
  });

  registerHandler(IPC_CHANNELS.TEAM_DISBAND, (_wc, raw) => {
    const input = parseWithSchema(teamIdInputSchema, raw);
    return requireTeam().disband({ teamId: input.teamId }, input.actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_MERGE_BRANCH, async (_wc, raw) => {
    const input = parseWithSchema(teamMemberActionInputSchema, raw);
    return requireTeam().mergeBranch(
      { teamId: input.teamId, memberId: input.memberId },
      input.actorSessionId,
    );
  });

  registerHandler(IPC_CHANNELS.TEAM_POST, (_wc, raw) => {
    const input = parseWithSchema(teamPostInputSchema, raw);
    return requireTeam().post({
      teamId: input.teamId,
      sender: input.sender,
      text: input.text,
      ...(input.channel !== undefined ? { channel: input.channel } : {}),
      ...(input.dmTo !== undefined ? { dmTo: input.dmTo } : {}),
      ...(input.actorSessionId !== undefined ? { actorSessionId: input.actorSessionId } : {}),
    });
  });

  registerHandler(IPC_CHANNELS.TEAM_READ, (_wc, raw) => {
    const input = parseWithSchema(teamReadInputSchema, raw);
    const { actorSessionId, ...readInput } = input;
    return requireTeam().read(
      {
        teamId: readInput.teamId,
        ...(readInput.since !== undefined ? { since: readInput.since } : {}),
        ...(readInput.seqs !== undefined ? { seqs: readInput.seqs } : {}),
        ...(readInput.limit !== undefined ? { limit: readInput.limit } : {}),
        ...(readInput.channel !== undefined ? { channel: readInput.channel } : {}),
        ...(readInput.status !== undefined ? { status: readInput.status } : {}),
      },
      actorSessionId,
    );
  });

  registerHandler(IPC_CHANNELS.TEAM_CREATE_CHANNEL, (_wc, raw) => {
    const input = parseWithSchema(teamCreateChannelInputSchema, raw);
    return requireTeam().createChannel(
      {
        teamId: input.teamId,
        name: input.name,
        ...(input.members !== undefined ? { members: input.members } : {}),
      },
      input.actorSessionId,
    );
  });

  registerHandler(IPC_CHANNELS.TEAM_LIST_CHANNELS, (_wc, raw) => {
    const input = parseWithSchema(teamIdInputSchema, raw);
    return requireTeam().listChannels(input.teamId, input.actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_GET_VIEW, (_wc, raw) => {
    const input = parseWithSchema(teamIdInputSchema, raw);
    return requireTeam().getView(input.teamId, input.actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_LIST_PENDING_APPROVALS, (_wc, raw) => {
    const input = parseWithSchema(teamIdInputSchema, raw);
    return requireTeam().listPendingApprovals(input.teamId, input.actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_TEMPLATE_LIST, (_wc, raw) => {
    const input = parseWithSchema(teamTemplateListInputSchema, raw);
    return requireTeam().templateList(input?.includeArchived ?? false, input?.actorSessionId);
  });

  registerHandler(IPC_CHANNELS.COLLABORATION_CATALOG, (_wc, raw) => {
    const host = requireTeam();
    if (!host.collaborationCatalog) throw unsupported(t('errors.ipcHost.collaborationCatalog'));
    return host.collaborationCatalog(parseWithSchema(collaborationCatalogSchema, raw));
  });
  registerHandler(IPC_CHANNELS.COLLABORATION_START, (_wc, raw) => {
    const host = requireTeam();
    if (!host.collaborationStart) throw unsupported(t('errors.ipcHost.collaborationStart'));
    return host.collaborationStart(parseWithSchema(collaborationStartSchema, raw));
  });
  registerHandler(IPC_CHANNELS.TEAM_ROSTER_DRAFT, (_wc, raw) => {
    const host = requireTeam();
    if (!host.rosterDraft) throw unsupported(t('errors.ipcHost.teamDraft'));
    const input = parseWithSchema(teamIdInputSchema, raw);
    return host.rosterDraft(input.teamId, input.actorSessionId);
  });
  registerHandler(IPC_CHANNELS.TEAM_MEMBER_PROMOTE_DRAFT, (_wc, raw) => {
    const host = requireTeam();
    if (!host.memberPromoteDraft) throw unsupported(t('errors.ipcHost.memberPromotionDraft'));
    const input = parseWithSchema(teamMemberPromoteDraftInputSchema, raw);
    return host.memberPromoteDraft(input.memberId, input.actorSessionId);
  });
  registerHandler(IPC_CHANNELS.TEAM_MEMBER_PROMOTE, (_wc, raw) => {
    const host = requireTeam();
    if (!host.memberPromote) throw unsupported(t('errors.ipcHost.memberPromotion'));
    const { actorSessionId, ...draft } = parseWithSchema(teamMemberPromoteInputSchema, raw);
    return host.memberPromote(draft, actorSessionId);
  });
  registerHandler(IPC_CHANNELS.TEAM_TEMPLATE_DELETE, (_wc, raw) => {
    const host = requireTeam();
    if (!host.templateDelete) throw unsupported(t('errors.ipcHost.teamDelete'));
    const input = parseWithSchema(teamTemplateDeleteSchema, raw);
    return host.templateDelete(input.templateId, input.actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_TEMPLATE_SAVE, (_wc, raw) => {
    const input = parseWithSchema(teamTemplateSaveInputSchema, raw);
    const { actorSessionId, ...payload } = input;
    return requireTeam().templateSave(payload, actorSessionId);
  });

  registerHandler(IPC_CHANNELS.TEAM_TEMPLATE_ARCHIVE, (_wc, raw) => {
    const input = parseWithSchema(teamTemplateArchiveInputSchema, raw);
    const { actorSessionId, ...payload } = input;
    return requireTeam().templateArchive(payload, actorSessionId);
  });

  return pump;
}
