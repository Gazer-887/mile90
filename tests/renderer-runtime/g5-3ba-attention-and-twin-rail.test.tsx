import { useScopedBackgroundTasks } from '../../src/renderer/src/hooks/useScopedBackgroundTasks';
import { useSessionState } from '../../src/renderer/src/hooks/useSessionController';
import type { BackgroundTaskChangeEvent } from '../../src/shared/contracts';
import popoverSource from '../../src/renderer/src/components/ui/Popover.tsx?raw';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Project, ScopedBackgroundTaskSummary, Session, SessionSection } from '../../src/shared/contracts';
import { ComposerTwinRail } from '../../src/renderer/src/components/chat/ComposerTwinRail';
import { useTwinRailPopoverController } from '../../src/renderer/src/components/chat/TwinRailPopover';
import { LeftSidebar, type LeftSidebarProps, type SidebarOrgActions } from '../../src/renderer/src/components/sidebar/LeftSidebar';
import { SessionRow, type SessionRowActions } from '../../src/renderer/src/components/sidebar/SessionRow';
import {
  buildBatchedPendingNotice, classifyBackgroundTaskTone, computeSessionAttention, dedupePendingAttentionItems,
} from '../../src/renderer/src/utils/attention-state';
import {
  activeUnmounts, browserFixture, FakeBrowserEnv, extractNodeText, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';

vi.mock('@renderer/components/ui/Popover', () => ({
  Popover: ({ open, onOpenChange, trigger, children }: {
    open?: boolean; onOpenChange?: (next: boolean) => void;
    trigger: React.ReactElement<{ onClick?: () => void }>; children: React.ReactNode;
  }) => (<>{React.cloneElement(trigger, { onClick: () => onOpenChange?.(!open) })}{open ? children : null}</>),
}));

const task: ScopedBackgroundTaskSummary = {
  taskId: 'job', sessionId: 'child', ownerSessionId: 'main', sourceKind: 'subagent', sourceLabel: '核查员',
  status: 'exited', command: 'npm test', shell: 'cmd', exitCode: 0, signal: null, stdoutLines: 2, stderrLines: 1,
  startedAt: '2026-01-01T00:00:00Z', endedAt: '2026-01-01T00:00:03Z',
};

it('跨来源按请求去重，过滤已结算审批，未读与运行任务不增加待办', () => {
  const pending = dedupePendingAttentionItems({
    approvals: [{ id: 'a' }], memberApprovals: [{ request: { id: 'a' } }, { id: 'b', state: 'resolved' }], vaultRequests: [{ id: 'v' }],
    subagentApprovals: [{ approvalId: 'a' }, { id: 'c', state: 'timedOut' }], questions: [{ requestId: 'q' }],
  });
  expect(pending.items.map(i => i.key)).toEqual(['approval:a', 'question:q', 'vault:v']);
  expect(pending.pendingCount).toBe(3);
  expect(dedupePendingAttentionItems({
    memberApprovals: [{ request: { id: 'm1' } }], subagentApprovals: [{ approvalId: 'm1' }, { approvalId: 'm2' }],
  }).pendingCount).toBe(2);
  expect(buildBatchedPendingNotice(pending.pendingCount).count).toBe(3);
  for (const isUnread of [true, false]) {
    expect(computeSessionAttention({ pendingCount: 3, runningBgCount: 2, isUnread, sessionStatus: 'completed' }))
      .toEqual({ pending_user: 3, unread: isUnread, running_bg: 2, settled: true });
  }
  expect(classifyBackgroundTaskTone({ status: 'killed', exitCode: null })).toBe('killed');
});

it('空轨不占位，成功绿、失败红、运行优先，仅后台任务不点亮团队胶囊', () => {
  const html = (...backgroundTasks: ScopedBackgroundTaskSummary[]) => renderToString(
    <ComposerTwinRail controller={{ isOpen: () => false, onOpenChange: () => vi.fn() }} backgroundTasks={backgroundTasks} />,
  );
  expect(html()).toContain('data-empty="1"');
  expect(html()).not.toContain('data-twin-rail-item="background"');
  expect(html(task)).toContain('data-twin-rail-item="background"');
  expect(html(task)).toContain('color:var(--status-success)');
  expect(html(task)).not.toContain('data-twin-rail-item="team"');
  const failed = { ...task, exitCode: 1 };
  expect(html(failed)).toContain('color:var(--status-danger)');
  expect(html(failed, { ...task, taskId: 'running', status: 'running' })).toContain('data-tone="running"');
});

it('点击后台任务才加载只读尾日志，可刷新收起', async () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const load = vi.fn(async () => ({
    ...task, stdoutTail: 'out [REDACTED]', stderrTail: 'err [REDACTED]', stdoutTruncated: false, stderrTruncated: false,
  }));
  function Assembly() {
    return <ComposerTwinRail controller={useTwinRailPopoverController()} backgroundTasks={[task]}
      onLoadBackgroundTaskTail={load} />;
  }
  const mounted = mountReactTree(<Assembly />);
  activeUnmounts.push(() => mounted.unmount());
  const click = async (label: string) => {
    const [button] = findElements(mounted.tree, el => el.type === 'button' && extractNodeText(el).includes(label));
    expect(button?.props.onClick).toBeTypeOf('function');
    (button!.props.onClick as () => void)();
    await Promise.resolve();
    mounted.flush();
  };
  await click('后台任务');
  const panel = () => findElements(mounted.tree, el => el.props['data-testid'] === 'twin-rail-popover-background')[0]!;
  expect(extractNodeText(panel())).toContain('核查员');
  expect(load).not.toHaveBeenCalled();
  await click('npm test');
  expect(load).toHaveBeenCalledWith('job');
  expect(extractNodeText(panel())).toContain('out [REDACTED]');
  expect(extractNodeText(panel())).toContain('err [REDACTED]');
  expect(findElements(panel(), el => el.type === 'button')).toHaveLength(2);
  expect(extractNodeText(panel())).not.toMatch(/kill|sendInput|发送输入|终止任务/i);
  await click('刷新日志');
  expect(load).toHaveBeenCalledTimes(2);
  await click('npm test');
  expect(extractNodeText(panel())).not.toContain('[REDACTED]');
});

it('尾日志浮层跨会话与关浮层防串台，迟到回执不落入新会话', async () => {
  expect(popoverSource).not.toContain('forceMount');
  browserFixture.activeEnv = new FakeBrowserEnv();
  type Detail = ScopedBackgroundTaskSummary & { stdoutTail: string; stderrTail: string; stdoutTruncated: boolean; stderrTruncated: boolean };
  const late = Promise.withResolvers<Detail>();
  const loadA = vi.fn(async (_id: string): Promise<Detail> => late.promise);
  const taskB = { ...task, taskId: 'job-b', ownerSessionId: 'session-b', sessionId: 'session-b', command: 'npm run build-b' };
  const loadB = vi.fn(async (_taskId: string): Promise<Detail> => ({
    ...taskB, stdoutTail: 'tail-of-b', stderrTail: '', stdoutTruncated: false, stderrTruncated: false,
  }));
  function Assembly({ tasks, load }: { tasks: ScopedBackgroundTaskSummary[]; load: (id: string) => Promise<Detail> }) {
    const controller = useTwinRailPopoverController();
    return <ComposerTwinRail controller={controller} backgroundTasks={tasks} onLoadBackgroundTaskTail={load} />;
  }
  const mounted = mountReactTree(<Assembly tasks={[task]} load={loadA} />);
  activeUnmounts.push(() => mounted.unmount());
  const clickButton = (label: string) => {
    const [button] = findElements(mounted.tree, el => el.type === 'button' && extractNodeText(el).includes(label));
    expect(button).toBeTruthy();
    (button!.props.onClick as () => void)();
    mounted.flush();
  };
  const panelTexts = () => findElements(mounted.tree, el => el.props['data-testid'] === 'twin-rail-popover-background')
    .map(extractNodeText);
  clickButton('后台任务');
  clickButton('npm test');
  expect(loadA).toHaveBeenCalledWith('job');
  mounted.update(<Assembly tasks={[taskB]} load={loadB} />);
  late.resolve({ ...task, stdoutTail: 'STALE-SESSION-SECRET', stderrTail: '', stdoutTruncated: false, stderrTruncated: false });
  await mounted.settle();
  expect(panelTexts().join('')).not.toContain('STALE-SESSION-SECRET');
  clickButton('npm run build-b');
  await mounted.settle();
  expect(loadB).toHaveBeenCalledWith('job-b');
  expect(panelTexts().join('')).toContain('tail-of-b');
  clickButton('后台任务'); // 关浮层
  expect(panelTexts()).toHaveLength(0);
  clickButton('后台任务'); // 重开浮层本身不自动发尾日志请求
  expect(loadB).toHaveBeenCalledTimes(1);
});

it('会话行数字与未读点可以独立出现或并存', () => {
  const session = { id: 's', title: '会话', status: 'running', updatedAt: task.startedAt } as Session;
  const row = (count: number, unread: boolean) => renderToString(
    <SessionRow session={session} pendingCount={count} unread={unread} selected={false}
      actions={{} as SessionRowActions} sections={[]} variant="default" />,
  );
  expect(row(0, true)).toContain('data-session-unread="1"');
  expect(row(0, true)).not.toContain('data-session-pending-count');
  expect(row(2, false)).not.toContain('data-session-unread');
  expect(row(2, true)).toContain('data-session-pending-count="2"');
  expect(row(2, true)).toContain('data-session-unread="1"');
});

it('挂载即恢复非活跃会话规范待处理键，点进会话只清未读不清待处理且不额外拉各会话待批', async () => {
  let emit!: (event: { sessionId: string; type: string; pending?: Record<string, string[]> }) => void;
  const getApprovals = vi.fn(async (_sessionId: string) => [{ id: 'a' }]);
  const listSnapshot = vi.fn(async () => ({ other: ['approval:sub-1', 'question:q1'] }));
  browserFixture.activeEnv = new FakeBrowserEnv({
    onSessionAttention: (listener: typeof emit) => { emit = listener; return vi.fn(); },
    listSessionAttention: listSnapshot,
    getPendingQuestions: async () => [],
    getPendingApprovals: getApprovals,
    vaultListPendingRequests: async () => [],
  });
  let state!: ReturnType<typeof useSessionState>;
  function Fixture() { state = useSessionState({} as Parameters<typeof useSessionState>[0]); return null; }
  const mounted = mountReactTree(<Fixture />);
  activeUnmounts.push(() => mounted.unmount());
  await mounted.settle();
  expect(listSnapshot).toHaveBeenCalledTimes(1);
  expect(state.sessionAttentionHydrated).toBe(true);
  expect(state.sessionPendingKeys).toEqual({ other: ['approval:sub-1', 'question:q1'] });
  state.setActiveSessionId('current');
  mounted.flush();
  emit({ sessionId: 'current', type: 'turn.completed' });
  emit({ sessionId: 'other', type: 'turn.failed' });
  expect([...state.unreadSessionIds]).toEqual(['other']);
  emit({ sessionId: 'child-of-other', type: 'approval.requested', pending: { other: ['approval:sub-1', 'question:q1', 'vault:v9'] } });
  mounted.flush();
  expect(state.sessionPendingKeys?.other).toHaveLength(3);
  expect([...state.unreadSessionIds]).toEqual(['other']);
  expect(getApprovals.mock.calls.some(([id]) => id === 'other')).toBe(false);
  state.setActiveSessionId('other');
  mounted.flush();
  expect([...state.unreadSessionIds]).toEqual([]);
  expect(state.sessionPendingKeys?.other).toHaveLength(3);
});

it('挂载拉取途中收到更新推送时丢弃迟到旧快照', async () => {
  const late = Promise.withResolvers<Record<string, string[]>>();
  let emit!: (event: { sessionId: string; type: string; pending?: Record<string, string[]> }) => void;
  browserFixture.activeEnv = new FakeBrowserEnv({
    listSessionAttention: () => late.promise,
    onSessionAttention: (listener: typeof emit) => { emit = listener; return vi.fn(); },
  });
  let state!: ReturnType<typeof useSessionState>;
  function Fixture() { state = useSessionState({} as Parameters<typeof useSessionState>[0]); return null; }
  const mounted = mountReactTree(<Fixture />);
  activeUnmounts.push(() => mounted.unmount());
  emit({ sessionId: 'fresh-s', type: 'approval.requested', pending: { 'fresh-s': ['approval:fresh'] } });
  late.resolve({ stale: ['approval:old'] });
  await mounted.settle();
  expect(state.sessionPendingKeys).toEqual({ 'fresh-s': ['approval:fresh'] });
});

it('切换后丢弃迟到结果，成功静默，重复失败事件只提醒一次', async () => {
  const late = Promise.withResolvers<ScopedBackgroundTaskSummary[]>();
  const failed = vi.fn();
  const off = vi.fn();
  let emit!: (event: BackgroundTaskChangeEvent) => void;
  let exitCode = 0;
  browserFixture.activeEnv = new FakeBrowserEnv({
    subscribeBackgroundTasks: (listener: typeof emit) => { emit = listener; return off; },
    listBackgroundTasks: async (id: string) => id === 'old' ? late.promise : [{ ...task, exitCode }],
  });
  function Fixture({ id }: { id: string }) {
    const { backgroundTasks } = useScopedBackgroundTasks(id, failed);
    return <span>{backgroundTasks.map(row => row.ownerSessionId).join(',')}</span>;
  }
  const mounted = mountReactTree(<Fixture id="old" />);
  activeUnmounts.push(() => mounted.unmount());
  mounted.update(<Fixture id="main" />);
  expect(off).toHaveBeenCalled();
  emit({ ...task, type: 'finished' });
  await mounted.settle();
  late.resolve([{ ...task, ownerSessionId: 'old' }]);
  await mounted.settle();
  expect(extractNodeText(mounted.tree)).toBe('main');
  expect(failed).not.toHaveBeenCalled();
  exitCode = 1;
  for (let i = 0; i < 2; i++) {
    emit({ ...task, type: 'finished', exitCode });
    await mounted.settle();
  }
  expect(failed).toHaveBeenCalledTimes(1);
});

it('在途旧列表先解析也不会清掉刚到的 finished 失败事件', async () => {
  const first = Promise.withResolvers<ScopedBackgroundTaskSummary[]>();
  const second = Promise.withResolvers<ScopedBackgroundTaskSummary[]>();
  const failed = vi.fn();
  let emit!: (event: BackgroundTaskChangeEvent) => void;
  let calls = 0;
  const failedRow = { ...task, status: 'exited' as const, exitCode: 7 };
  browserFixture.activeEnv = new FakeBrowserEnv({
    subscribeBackgroundTasks: (listener: typeof emit) => { emit = listener; return vi.fn(); },
    listBackgroundTasks: () => { calls += 1; return calls === 1 ? first.promise : second.promise; },
  });
  function Fixture() {
    useScopedBackgroundTasks('main', failed);
    return null;
  }
  const mounted = mountReactTree(<Fixture />);
  activeUnmounts.push(() => mounted.unmount());
  // 同栈先 resolve 旧列表（微任务 C1 先排队），再发 finished（微任务 M1 后排队），精确覆盖旧实现 C1 先于 M1 清集的竞态。
  first.resolve([{ ...task, status: 'running', exitCode: null }]);
  emit({ ...task, type: 'finished', status: 'exited', exitCode: 7 });
  second.resolve([failedRow]);
  await mounted.settle();
  expect(calls).toBeGreaterThanOrEqual(2);
  expect(failed).toHaveBeenCalledTimes(1);
  expect(failed.mock.calls[0]![0]).toMatchObject({ taskId: task.taskId, exitCode: 7 });
});

it('finished 记录未被快照列出时保留到后续快照核对，成功始终静默', async () => {
  const failed = vi.fn();
  let emit!: (event: BackgroundTaskChangeEvent) => void;
  const snapshots: ScopedBackgroundTaskSummary[][] = [[]];
  let listCalls = 0;
  browserFixture.activeEnv = new FakeBrowserEnv({
    subscribeBackgroundTasks: (listener: typeof emit) => { emit = listener; return vi.fn(); },
    listBackgroundTasks: () => { listCalls += 1; return Promise.resolve(snapshots.shift() ?? []); },
  });
  function Fixture() {
    useScopedBackgroundTasks('main', failed);
    return null;
  }
  const mounted = mountReactTree(<Fixture />);
  activeUnmounts.push(() => mounted.unmount());
  await mounted.settle();
  emit({ ...task, type: 'finished', status: 'exited', exitCode: 1 });
  snapshots.push([]);
  await mounted.settle();
  expect(failed).not.toHaveBeenCalled();
  emit({ ...task, type: 'started', status: 'running', exitCode: null });
  snapshots.push([{ ...task, status: 'exited', exitCode: 1 }]);
  await mounted.settle();
  expect(failed).toHaveBeenCalledTimes(1);
  emit({ ...task, taskId: 'ok-task', type: 'finished', status: 'exited', exitCode: 0 });
  snapshots.push([{ ...task, taskId: 'ok-task', status: 'exited', exitCode: 0 }]);
  await mounted.settle();
  expect(failed).toHaveBeenCalledTimes(1);
  expect(listCalls).toBeGreaterThanOrEqual(4);
});

const noopAsync = async () => undefined;
function sidebarSession(id: string, over: Partial<Session> = {}): Session {
  return {
    id, projectId: null, title: `会话 ${id}`, workspaceRoot: 'C:/DemoRepo-Work', status: 'idle', permissionMode: 'ask', activeTurnId: null,
    draftText: '', draftUpdatedAt: null, kind: 'main', parentSessionId: null, providerId: null, modelId: null, workMode: 'chat',
    archivedAt: null, pinnedAt: null, starredAt: null, sectionId: null, deletedAt: null,
    createdAt: '2026-11-19T00:00:00.000Z', updatedAt: '2026-11-19T00:00:00.000Z', ...over,
  };
}

it('分组与项目折叠时向上汇总待处理且不重复计入置顶会话，展开后还原行级徽标', () => {
  const section = { id: 'sec-1', name: '研发组' } as SessionSection;
  const org: SidebarOrgActions = {
    renameSession: noopAsync, setPinned: noopAsync, setStarred: noopAsync, setArchived: noopAsync, moveToSection: noopAsync,
    requestDelete: () => undefined, restoreSession: noopAsync, listArchived: async () => [], listDeleted: async () => [],
    sections: [section], createSection: noopAsync, renameSection: noopAsync, requestDeleteSection: () => undefined,
    renameProject: noopAsync, requestRemoveProject: () => undefined, copy: noopAsync,
  };
  const props: LeftSidebarProps = {
    projects: [{ id: 'p-1', name: '项目甲' } as Project], activeProjectId: null, activeSessionId: null,
    sessions: [sidebarSession('s1', { sectionId: 'sec-1' }), sidebarSession('s2', { sectionId: 'sec-1' }),
      sidebarSession('s3', { sectionId: 'sec-1', pinnedAt: '2026-11-20T00:00:00.000Z' }), sidebarSession('s4', { projectId: 'p-1' })],
    pendingCountBySession: new Map([['s1', 2], ['s2', 1], ['s3', 4], ['s4', 2]]),
    onSelectProject: () => undefined, onCreateProject: noopAsync, onSelectSession: () => undefined,
    onNewSession: () => undefined, onCollapse: () => undefined, onOpenSettings: () => undefined, org,
  };
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const mounted = mountReactTree(<LeftSidebar {...props} />);
  activeUnmounts.push(() => mounted.unmount());
  const groupBadges = () => findElements(mounted.tree, el => el.props['data-group-pending-count'] !== undefined).map(extractNodeText);
  const rowBadges = () => findElements(mounted.tree, el => el.props['data-session-pending-count'] !== undefined).map(extractNodeText);
  expect(groupBadges()).toEqual([]);
  expect(rowBadges()).toHaveLength(4);
  const collapseByLabel = (label: string) => {
    const [button] = findElements(mounted.tree, el => el.type === 'button'
      && String(el.props['aria-label'] ?? '').includes(label));
    expect(button).toBeTruthy();
    (button!.props.onClick as () => void)();
    mounted.flush();
  };
  collapseByLabel('研发组');
  expect(groupBadges()).toEqual(['3']);
  collapseByLabel('项目甲');
  expect(groupBadges()).toEqual(['3', '2']);
  expect(rowBadges()).toEqual(['4']);
  collapseByLabel('研发组');
  collapseByLabel('项目甲');
  expect(groupBadges()).toEqual([]);
  expect(rowBadges()).toHaveLength(4);
});
