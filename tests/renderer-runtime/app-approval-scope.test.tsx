import type * as ReactModule from 'react';
import { expect, it, vi } from 'vitest';
import type { ApprovalRequest, SubmitApprovalInput } from '@shared/contracts';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { createHookRuntime, findElementNode, getActiveHookRuntime, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

it('主会话将放行范围交给宿主，审批失败保留卡片，旧回执只移除原会话的卡片', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, createDeferred, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    const mods = await loadFreshAppModules();
    const { ApprovalBanner, ApprovalPager } = await import('@renderer/components/chat/ApprovalBanner');
    const first = makeSession('first');
    const second = makeSession('second');
    const requests = (sessionId: string): ApprovalRequest[] => [{
      id: `${sessionId}-approval`, sessionId, turnId: 'turn', callId: 'call',
      action: {
        sessionId, turnId: 'turn', callId: 'call', actionType: 'read', toolName: 'read_file',
        normalizedPath: '/external/file.txt', command: null, args: [], cwd: null,
        beforeContentHash: null, afterContentHash: null, envPolicy: null, actionDigest: 'hash',
      },
      summary: '读取外部文件', consequence: '将读取文件', isProtectedPath: false, isCrossWorkspace: true,
      sendsToModel: true, requestedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      pathTier: 'L2', grantScopeRoot: '/external', grantAccess: 'ro', allowPermanentGrant: true,
    }];
    const pending = createDeferred<void>();
    const respondApproval = vi.fn<(input: SubmitApprovalInput) => Promise<void>>()
      .mockRejectedValueOnce(new Error('提交暂时失败'))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(undefined);
    const listSessionGrants = vi.fn(async (_id: string) => []);
    const app = mountHeadlessApp(mods, {
      getSession: async (id: string) => ({
        ...makeEmptyDetail(id === first.id ? first : second),
        approvalAudits: [{ id: `${id}-audit`, decision: 'pending' }],
      }),
      listSessions: async () => [first, second], getPendingApprovals: async (id: string) => requests(id),
      respondApproval, listSessionGrants,
    });
    window.setInterval = () => 1;
    window.clearInterval = () => undefined;
    const pagerHooks = createHookRuntime();
    const getRespond = (sessionId: string) => {
      const pager = findElementNode(app.tree(), (element) => element.type === ApprovalPager);
      expect(pager, sessionId).not.toBeNull();
      const previousRuntime = getActiveHookRuntime();
      try {
        setActiveHookRuntime(pagerHooks.runtime);
        pagerHooks.beginRender();
        const tree = ApprovalPager(pager!.props as unknown as ReactModule.ComponentProps<typeof ApprovalPager>);
        const card = findElementNode(tree, (element) => element.type === ApprovalBanner);
        expect((card?.props.request as ApprovalRequest | undefined)?.id).toBe(`${sessionId}-approval`);
        expect(card!.props.onRespond).toBeTypeOf('function');
        return card!.props.onRespond as ReactModule.ComponentProps<typeof ApprovalBanner>['onRespond'];
      } finally {
        setActiveHookRuntime(previousRuntime);
      }
    };
    await app.drain();
    app.triggerSelectSessionFromSidebar(first.id);
    await app.drain();
    const firstRespond = getRespond(first.id);
    await expect(firstRespond('first-approval', 'approved', null, 'session')).rejects.toThrow('提交暂时失败');
    await app.drain();
    const firstSuccess = getRespond(first.id)('first-approval', 'approved', null, 'session');
    expect(respondApproval).toHaveBeenNthCalledWith(2, { sessionId: 'first', approvalId: 'first-approval', decision: 'approved', grantScope: 'session' });
    app.triggerSelectSessionFromSidebar(second.id);
    await app.drain();
    const secondRespond = getRespond(second.id);
    await expect(firstRespond('first-approval', 'approved', null, 'session')).rejects.toThrow('已离开当前会话');
    expect(respondApproval).toHaveBeenCalledTimes(2);
    pending.resolve();
    await firstSuccess;
    await app.drain();
    getRespond(second.id);
    await secondRespond('second-approval', 'approved', null, 'session');
    expect(respondApproval).toHaveBeenLastCalledWith({ sessionId: 'second', approvalId: 'second-approval', decision: 'approved', grantScope: 'session' });
    expect(listSessionGrants.mock.calls).toEqual([['first'], ['second']]);
  });
});
