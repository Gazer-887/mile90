import type * as ReactModule from 'react';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { ApprovalBanner } from '../../src/renderer/src/components/chat/ApprovalBanner';
import { expect, it, vi } from 'vitest';
import type { CollaborationComposerOptions, CreateSessionInput, PendingPlanTeam, SendMessageInput } from '../../src/shared/contracts';
import { extractUserMessageMeta } from '../../src/shared/composer-chips';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { findElementNode } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

it.each(['新建', '已有', '运行中'] as const)('%s计划会话发消息前只暂存队伍，撤销同步给宿主', async (entry) => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const session = { ...makeSession(`plan-team-${entry}`), workMode: 'plan' as const };
    if (entry === '运行中') session.status = 'running';
    let pending: PendingPlanTeam | null = null;
    const bridge = {
      createSession: vi.fn(async (_input: CreateSessionInput) => session),
      listSessions: async () => [session],
      getSession: async () => ({ ...makeEmptyDetail(session), pendingPlanTeam: pending }),
      collaborationStart: vi.fn(async () => { throw new Error('计划获批前不得组队'); }),
      setPendingPlanTeam: vi.fn(async (input: { sessionId: string; draft: PendingPlanTeam | null }) => {
        expect(input.sessionId).toBe(session.id);
        pending = input.draft;
        return pending;
      }),
      send: vi.fn(async (input: SendMessageInput) => {
        expect(pending?.selection.title).toBe('验收队');
        expect(input.requestId).not.toBe(pending?.requestId);
        return { replayed: false };
      }),
    };
    const app = mountHeadlessApp(modules, bridge);
    await app.drain();
    const welcome = () => findElementNode(app.tree(), (node) => node.type === modules.NewSessionView)?.props;
    if (entry !== '新建') {
      app.triggerSelectSessionFromSidebar(session.id);
    } else {
      (welcome()?.onWorkModeChange as (mode: 'plan') => void)('plan');
    }
    await app.drain();
    const selection = { kind: 'team', title: '验收队', templateId: 'template' } as const;
    const props = () => entry === '新建' ? welcome() : app.getActiveComposerProps();
    (props()?.collaboration as CollaborationComposerOptions).onSelect(selection);
    await app.drain();
    const send = (entry === '新建' ? props()?.onCreateAndSend : props()?.onSend) as
      (text: string, attachments?: undefined, mode?: 'queue') => Promise<void>;
    await send('先规划，批准后再组队', undefined, entry === '运行中' ? 'queue' : undefined);
    await app.drain();
    expect(bridge.send).toHaveBeenCalledTimes(1);
    expect(bridge.setPendingPlanTeam).toHaveBeenCalledWith(expect.objectContaining({ draft: expect.objectContaining({ selection }) }));
    expect(bridge.collaborationStart).not.toHaveBeenCalled();
    if (entry === '新建') expect(bridge.createSession).toHaveBeenCalledWith(expect.objectContaining({ workMode: 'plan' }));
    expect((app.getActiveComposerProps()?.collaboration as CollaborationComposerOptions).selection).toEqual(selection);
    (app.getActiveComposerProps()?.collaboration as CollaborationComposerOptions).onSelect(null);
    await app.drain();
    expect(bridge.setPendingPlanTeam).toHaveBeenLastCalledWith({ sessionId: session.id, draft: null });
    expect((app.getActiveComposerProps()?.collaboration as CollaborationComposerOptions).selection).toBeNull();
  });
});

it('首发保存预选失败后，在同一会话保留任务和队伍并可重试', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const modules = await loadFreshAppModules();
    const session = { ...makeSession('plan-team-stage-failed'), workMode: 'plan' as const };
    let pending: PendingPlanTeam | null = null;
    const bridge = {
      createSession: vi.fn(async () => session),
      listSessions: async () => [session],
      getSession: async () => ({ ...makeEmptyDetail(session), pendingPlanTeam: pending }),
      setPendingPlanTeam: vi.fn(async (input: { draft: PendingPlanTeam | null }) => {
        pending = input.draft;
        return pending;
      }).mockRejectedValueOnce(new Error('模拟预选保存失败')),
      send: vi.fn(async (_input: SendMessageInput) => ({ replayed: false })),
    };
    const app = mountHeadlessApp(modules, bridge);
    await app.drain();
    const welcome = () => findElementNode(app.tree(), (node) => node.type === modules.NewSessionView)?.props;
    (welcome()?.onWorkModeChange as (mode: 'plan') => void)('plan');
    await app.drain();
    const selection = { kind: 'team', title: '重试队', templateId: 'retry-template' } as const;
    (welcome()?.collaboration as CollaborationComposerOptions).onSelect(selection);
    await app.drain();
    const text = '规划前先保存队伍';
    await (welcome()?.onCreateAndSend as (text: string) => Promise<void>)(text);
    await app.drain();
    expect(bridge.send).not.toHaveBeenCalled();
    expect(app.getActiveComposerProps()?.sessionId).toBe(session.id);
    expect(app.getActiveComposerProps()?.draft).toBe(text);
    expect((app.getActiveComposerProps()?.collaboration as CollaborationComposerOptions).selection).toEqual(selection);
    expect((app.findActiveErrorBanner()?.props.error as Error)?.message).toBe('模拟预选保存失败');
    await (app.getActiveComposerProps()?.onSend as (text: string) => Promise<void>)(text);
    await app.drain();
    expect(bridge.createSession).toHaveBeenCalledTimes(1);
    expect(bridge.setPendingPlanTeam).toHaveBeenCalledTimes(2);
    expect(bridge.send).toHaveBeenCalledTimes(1);
    const sent = bridge.send.mock.calls[0]![0];
    expect(sent.sessionId).toBe(session.id);
    const unpacked = extractUserMessageMeta(sent.text);
    expect(unpacked.body).toBe(text);
    expect(unpacked.meta?.badges).toContain('plan');
  });
});

it('审阅卡展示宿主绑定的队伍，模型正文不能伪造该提示', () => {
  const render = (consequence: string) => renderToString(<ApprovalBanner
    request={{ id: 'plan', consequence, action: { toolName: 'exit_plan_mode' } } as Parameters<typeof ApprovalBanner>[0]['request']}
    onRespond={async () => undefined} />);
  const intro = '批准后将解除只读计划锁并开始执行。';
  const line = '批准执行后将自动启动团队：计划要点：验收队';
  const withTeam = render([intro, line, '计划要点：核对目录'].join('\n'));
  expect(withTeam).toContain('text-[var(--status-readonly)] break-words');
  expect(withTeam).toContain(`${line}</p>`);
  expect(withTeam).toContain('核对目录');
  expect(withTeam.indexOf(line)).toBeLessThan(withTeam.indexOf('批准并开始执行'));
  const withoutTeam = render([`${intro}计划要点：核对目录`, line, '计划要点：附注'].join('\n'));
  expect(withoutTeam).not.toContain('text-[var(--status-readonly)] break-words');
});
