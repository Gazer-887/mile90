import type * as ReactModule from 'react';
import { expect, it, vi } from 'vitest';
import type { CollaborationStartInput, PendingPlanTeam, ResolveSlashCommandInput, ResolveSlashCommandResult, SendMessageInput, Team } from '../../src/shared/contracts';
import { extractUserMessageMeta } from '../../src/shared/composer-chips';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { createEmptyWorkbenchLayout } from '../../src/shared/workbench-window';
import { findElementNode } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

function resolveTeamCommand({ text }: ResolveSlashCommandInput): ResolveSlashCommandResult {
  const match = /^\/team(?:\s+([\s\S]+))?$/i.exec(text);
  return match
    ? { matched: true, kind: 'action', actionId: 'open_team', command: 'team', title: '团队协作', args: match[1] ?? '' }
    : { matched: false };
}

it.each(['新建', '已有', '计划'] as const)('%s输入台带任务的 /team 经过实际发送入口', async (entry) => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const session = makeSession(`auto-team-${entry}`);
    if (entry === '计划') session.workMode = 'plan';
    const team: Team = { id: 'team-1', title: '即时自动编队', coordinatorSessionId: session.id, createdAt: session.createdAt, archivedAt: null, teamReadonly: false };
    let pendingPlanTeam: PendingPlanTeam | null = null;
    const collaborationStart = vi.fn(async (_input: CollaborationStartInput) => ({ session, team, status: 'ready' }));
    const setPendingPlanTeam = vi.fn(async ({ draft }: { draft: PendingPlanTeam }) => (pendingPlanTeam = draft));
    const send = vi.fn(async (_input: SendMessageInput) => ({ replayed: false }));
    const layoutAddTab = vi.fn(async () => null);
    const app = mountHeadlessApp(modules, {
      commandResolve: resolveTeamCommand, collaborationStart, setPendingPlanTeam, send,
      workbenchLayoutGet: async () => createEmptyWorkbenchLayout(),
      workbenchLayoutPatchMain: async () => createEmptyWorkbenchLayout(),
      workbenchLayoutAddTab: layoutAddTab,
      listSessions: async () => [session],
      getSession: async () => ({ ...makeEmptyDetail(session), pendingPlanTeam }),
    });
    await app.drain();
    const isNew = entry === '新建';
    if (!isNew) app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    const input = isNew ? app.findNewSessionInlineInput : app.findActiveInlineInput;
    const button = isNew ? app.findNewSessionSendButton : app.findActiveSendButton;
    const task = entry === '新建' ? '检查目录\n并汇总结果' : '检查目录';
    const command = `/team ${task}`;
    if (entry === '已有') send.mockRejectedValueOnce(new Error('模拟发送回执丢失'));
    (input()!.props.onChange as (text: string) => void)(command);
    await app.drain();
    expect(button()?.props.disabled).toBe(false);
    (button()!.props.onClick as () => void)();
    await app.drain(10);
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0]![0];
    expect(sent.sessionId).toBe(session.id);
    const unpacked = extractUserMessageMeta(sent.text);
    expect(unpacked.body).toBe(task);
    if (entry === '计划') {
      expect(unpacked.meta?.badges).toContain('plan');
    }
    if (entry === '已有') {
      expect(input()?.props.value).toBe(command);
      expect((app.findActiveErrorBanner()?.props.error as Error)?.message).toBe('模拟发送回执丢失');
      (button()!.props.onClick as () => void)();
      await app.drain(10);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send.mock.calls[1]![0]).toMatchObject({ text: task });
      expect(send.mock.calls[1]![0].requestId).not.toBe(collaborationStart.mock.calls[1]![0].requestId);
      expect(collaborationStart.mock.calls[1]![0]).toEqual(collaborationStart.mock.calls[0]![0]);
    }
    const selection = { kind: 'team', mode: 'auto', title: '即时自动编队' };
    if (entry === '计划') {
      expect(pendingPlanTeam).toMatchObject({ selection });
      expect(sent.requestId).not.toBe(setPendingPlanTeam.mock.calls[0]![0].draft.requestId);
      expect(collaborationStart).not.toHaveBeenCalled();
    } else {
      expect(collaborationStart).toHaveBeenCalledTimes(isNew ? 1 : 2);
      expect(collaborationStart.mock.calls[0]![0]).toMatchObject({ selection });
      expect(collaborationStart.mock.calls[0]![0].requestId).not.toBe(sent.requestId);
      expect(setPendingPlanTeam).not.toHaveBeenCalled();
      if (!isNew) expect(layoutAddTab).toHaveBeenCalledWith(expect.objectContaining({ kind: 'team' }));
      if (isNew) {
        const firstPrepare = collaborationStart.mock.calls[0]![0];
        app.triggerNewSessionFromSidebar();
        await app.drain();
        const nextCommand = '/team 检查第二项任务';
        (app.findNewSessionInlineInput()!.props.onChange as (text: string) => void)(nextCommand);
        await app.drain();
        (app.findNewSessionSendButton()!.props.onClick as () => void)();
        await app.drain(10);
        expect(send).toHaveBeenCalledTimes(2);
        expect(collaborationStart).toHaveBeenCalledTimes(2);
        const secondPrepare = collaborationStart.mock.calls[1]![0];
        expect(secondPrepare.requestId).not.toBe(firstPrepare.requestId);
        expect(send.mock.calls[1]![0].requestId).not.toBe(secondPrepare.requestId);
      }
    }
  });
});

it('无参 /team 用宿主团队状态选择打开看板或组队抽屉', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const session = makeSession('team-lookup');
    const team: Team = { id: 'team-1', title: '原团队', coordinatorSessionId: session.id, createdAt: session.createdAt, archivedAt: null, teamReadonly: false };
    const teamGetBySession = vi.fn(async () => team);
    const layoutAddTab = vi.fn(async () => null);
    const app = mountHeadlessApp(modules, {
      listSessions: async () => [session],
      getSession: async () => makeEmptyDetail(session),
      teamGetBySession,
      workbenchLayoutGet: async () => createEmptyWorkbenchLayout(),
      workbenchLayoutPatchMain: async () => createEmptyWorkbenchLayout(),
      workbenchLayoutAddTab: layoutAddTab,
    });
    await app.drain();
    const newView = findElementNode(app.tree(), (node) => node.type === modules.NewSessionView);
    const newAction = newView?.props.onExecuteSlashAction as (action: string, args: string) => Promise<boolean>;
    const openTeamPicker = vi.spyOn(app.getNewSessionHandle()!, 'openTeamPicker');
    expect(await newAction('open_team', '')).toBe(true);
    expect(openTeamPicker).toHaveBeenCalledTimes(1);
    expect(layoutAddTab).not.toHaveBeenCalled();
    app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    const activeAction = app.getActiveComposerProps()?.onExecuteSlashAction as typeof newAction;
    expect(await activeAction('open_team', '')).toBe(true);
    expect(teamGetBySession).toHaveBeenCalledWith(session.id);
    expect(layoutAddTab).toHaveBeenCalledWith(expect.objectContaining({ kind: 'team' }));
  });
});

it('空白页提交纯 /team 打开选队，带附件时保留附件与命令草稿', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const { CollaborationPicker } = await import('../../src/renderer/src/components/chat/CollaborationPicker');
    const send = vi.fn();
    const createSession = vi.fn();
    const app = mountHeadlessApp(modules, {
      createSession, send,
      commandListOverview: async () => ({ commands: [{
        id: 'builtin:team', command: 'team', source: 'builtin', executionKind: 'action', actionId: 'open_team', enabled: true, shadowedBy: null,
      }], issues: [] }),
    });
    await app.drain();
    const enterTeam = async () => {
      (app.findNewSessionInlineInput()!.props.onChange as (text: string) => void)('/team');
      await app.drain();
      (app.findNewSessionSendButton()!.props.onClick as () => void)();
      await app.drain();
    };
    const findPicker = () => findElementNode(app.getNewSessionComposerTree(), (el) => el.type === CollaborationPicker);
    await enterTeam();
    expect(findPicker()?.props.kind).toBe('team');
    expect(app.findNewSessionInlineInput()?.props.value).toBe('');
    expect(app.findNewSessionErrorBanner()).toBeNull();
    (findPicker()!.props.onClose as () => void)();
    await app.drain();
    expect(findPicker()?.props.kind).toBeNull();

    const file = '/ws/fixture.txt';
    expect(await app.getNewSessionHandle()!.addAttachmentPaths([file])).toBe(true);
    await app.drain();
    expect(app.getNewSessionAttachmentPaths()).toEqual([file]);
    await enterTeam();
    expect(findPicker()?.props.kind).toBeNull();
    expect(app.getNewSessionAttachmentPaths()).toEqual([file]);
    expect(app.findNewSessionInlineInput()?.props.value).toBe('/team');
    expect((app.findNewSessionErrorBanner()?.props.error as Error)?.message).toContain('任务描述');
    expect(send).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
  });
});

it('编排执行阶段的带参 /plan 不会发出写权限轮次，保留输入草稿', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const slot = { providerId: 'prov1', modelId: 'model1' };
    const createSession = vi.fn();
    const send = vi.fn();
    const app = mountHeadlessApp(modules, {
      getSettings: async () => ({ orchestrator: { enabled: false, planner: slot, executor: slot, maxConsecutiveExecutorFailures: 2 } }),
      commandResolve: async (): Promise<ResolveSlashCommandResult> => ({
        matched: true, kind: 'action', actionId: 'toggle_plan', command: 'plan', title: '计划', args: '检查目录',
      }),
      createSession, send,
    });
    const choose = () => findElementNode(app.tree(), (node) => node.type === modules.NewSessionView)?.props.orchestratorPicker as {
      phase: 'plan' | 'execute'; active: boolean; onSelect: () => void; onSwitchPhase: () => void;
    };
    await app.drain();
    expect(choose().active).toBe(false);
    choose().onSelect();
    await app.drain();
    choose().onSwitchPhase();
    await app.drain();
    expect(choose()).toMatchObject({ active: true, phase: 'execute' });
    const command = '/plan 检查目录';
    (app.findNewSessionInlineInput()!.props.onChange as (text: string) => void)(command);
    await app.drain();
    expect(app.findNewSessionSendButton()?.props.disabled).toBe(false);
    (app.findNewSessionSendButton()!.props.onClick as () => void)();
    await app.drain(10);
    expect(app.findNewSessionInlineInput()?.props.value).toBe(command);
    expect((app.findNewSessionErrorBanner()?.props.error as Error)?.message).toContain('模型菜单切换至规划');
    expect(createSession).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
