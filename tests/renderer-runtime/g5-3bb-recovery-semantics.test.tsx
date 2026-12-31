import { FakeBrowserEnv, browserFixture, extractNodeText, findElements, makeMessage, makeTurn, mountReactTree } from './plan18-stage2-ui-harness';
import { SubagentToolResultCard } from '../../src/renderer/src/components/chat/TimelineList';
import { SubagentSessionTabView } from '../../src/renderer/src/components/chat/SubagentSessionTabView';
import { useCollaborationController } from '../../src/renderer/src/hooks/useCollaborationController';
import type { SessionDetail, SessionStatus, SubagentRunRecord, Turn } from '../../src/shared/contracts';
import { createEmptyWorkbenchLayout, type WorkbenchTabState } from '@shared/workbench-window';
import React from 'react';
import { expect, it, vi } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings } from '../../src/shared/desktop';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import pipeline from '../../src/renderer/src/hooks/useComposerPipeline.ts?raw';
import controllerSource from '../../src/renderer/src/hooks/useCollaborationController.tsx?raw';
import { useComposerPipeline } from '../../src/renderer/src/hooks/useComposerPipeline';
import side from '../../src/renderer/src/components/chat/SideConversationPanel.tsx?raw';
import app from '../../src/renderer/src/App.tsx?raw';
import {
  canUseAutoResumeCountdown, classifySubagentRecovery, findExistingSubagentTab,
  isConfigBlockedError, isConfigBlockedErrorLike, resolveConfigRecoveryState,
  resolveHandbackActions, resolveSubagentRunForTab, useConfigRecoveryController,
  type BlockedSendRecord, type ConfigRecoveryControllerInput,
} from '../../src/renderer/src/utils/recovery-semantics';

vi.mock('../../src/renderer/src/components/team/TeamMemberSessionView', () => ({
  TeamMemberSessionView: () => <div data-testid="member-session-stub" />,
}));

vi.mock('../../src/renderer/src/components/settings/BrowserSettingsPane', () => ({
  BrowserSettingsPane: ({ onUpdateSettings }: {
    onUpdateSettings: (fn: (current: AppSettings) => AppSettings) => Promise<boolean>;
  }) => <button data-save onClick={() => onUpdateSettings(current => current)} />,
}));

it('仅主动重启可倒计时', () => {
  expect(canUseAutoResumeCountdown('explicit_restart')).toBe(true);
  for (const reason of [null, undefined, '', 'explicit_restart ', 'crash', 'interrupted', 'handback',
    'config_saved', 'subagent_interrupted', 'manual_stop', 'approval_denied', 'expired', 'emergency_stop']) {
    expect(canUseAutoResumeCountdown(reason)).toBe(false);
  }
});

it('配置错误保守识别，非阻塞时即使保存也隐藏', () => {
  for (const text of ['PROVIDER_NOT_CONFIGURED', 'MISSING_API_KEY', 'AUTH_FAILED', '401',
    'HTTP 401 Unauthorized', 'http_401', 'No usable model provider or API key is configured.',
    '尚未配置可用的模型供应商或 API Key。', '模型未就绪',
    '未配置供应商 deepseek 的 API Key，无法发起模型请求',
    '未配置供应商 openai 的 API Key',
    'Set an API key for provider openai before running Chat.',
    'Provider openai has no API key configured.',
    'Authentication failed for openai (HTTP 401). Check the API key.',
    '模型请求被拒绝（HTTP 401）：invalid key',
    'OpenAI 鉴权失败（HTTP 401）：请检查 API Key']) {
    expect(isConfigBlockedError(text)).toBe(true);
  }
  for (const text of [undefined, null, 'timeout', 'PROVIDER_ERROR', 'file 401.txt', '1401', '用户取消']) {
    expect(isConfigBlockedError(text)).toBe(false);
  }
  expect(isConfigBlockedErrorLike({ code: 'VALIDATION_ERROR', message: '未配置供应商 x 的 API Key', detail: null })).toBe(true);
  expect(isConfigBlockedErrorLike({ code: 'PROVIDER_ERROR', message: 'denied', detail: 'http_401' })).toBe(true);
  expect(isConfigBlockedErrorLike({ code: 'VALIDATION_ERROR', message: '路径非法' })).toBe(false);
  for (const hasConfigBlockedTurn of [false, true]) {
    for (const configSavedEffective of [false, true]) {
      expect(resolveConfigRecoveryState({ hasConfigBlockedTurn, configSavedEffective })).toEqual({
        visible: hasConfigBlockedTurn, ready: hasConfigBlockedTurn && configSavedEffective,
        actionLabelKey: 'chat.recoveryContinueOriginal', returnLabelKey: 'settings.a.shell.returnAndContinue',
      });
    }
  }
});

it('设置保存完成后仍停留，只有点击返回并继续才交给原任务', async () => {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const resume = vi.fn();
  const close = vi.fn();
  const save = vi.fn(async () => true);
  const render = (visible: boolean, ready: boolean) => (
    <SettingsOverlay open initialSection="agents-browser" settings={DEFAULT_HOST_APP_SETTINGS}
      configRecovery={{ visible, ready, onReturnAndContinue: resume }}
      onUpdateSettings={save} providers={[]} modelMetadata={[]} appInfo={null}
      onRefreshProviders={async () => undefined} onRefreshModels={async () => undefined} onClose={close} />
  );
  const mounted = mountReactTree(render(false, false));
  try {
    const buttons = () => findElements(mounted.tree, el => el.type === 'button' &&
      el.props['data-testid'] === 'settings-return-and-continue');
    expect(buttons()).toHaveLength(0);
    mounted.update(render(true, false));
    expect(buttons()[0].props.disabled).toBe(true);
    expect(extractNodeText(buttons()[0])).toContain('返回并继续');
    const saveButton = findElements(mounted.tree, el => el.props['data-save'] === true)[0];
    await (saveButton.props.onClick as () => Promise<boolean>)();
    expect(save).toHaveBeenCalledOnce();
    mounted.update(render(true, true));
    expect(close).not.toHaveBeenCalled();
    expect(resume).not.toHaveBeenCalled();
    expect(buttons()[0].props.disabled).toBeFalsy();
    (buttons()[0].props.onClick as () => void)();
    expect(resume).toHaveBeenCalledOnce();
  } finally {
    mounted.unmount();
  }
});

it('真实发送预检失败保留本次原文，切换会话即解除关联', async () => {
  const sendMessage = vi.fn();
  browserFixture.activeEnv = new FakeBrowserEnv({ sendMessage, listSessions: async () => [] });
  const setHostError = vi.fn();
  const activeSessionIdRef = { current: 'a' };
  let current!: ReturnType<typeof useComposerPipeline>;
  function Harness() {
    const args = [
      {},
      { activeSessionIdRef, activeSessionId: activeSessionIdRef.current, setHostError,
        activeDetailRef: { current: { session: { id: activeSessionIdRef.current }, turns: [{ id: 'old' }] } },
        refreshQueueSnapshot: async () => undefined },
      { collaborationDrafts: {} }, {}, { activeInitialRecoveryClaimRef: { current: null } },
      { assertModelChoiceCurrent: () => undefined, resolveSelectedModel: () => ({ hasKey: false }) },
    ] as unknown as Parameters<typeof useComposerPipeline>;
    current = useComposerPipeline(...args);
    return null;
  }
  const mounted = mountReactTree(<Harness />);
  try {
    await expect(current.handleSendInActiveSession('本次任务')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    mounted.flush();
    expect(current.blockedSend).toMatchObject({
      sessionId: 'a', turnId: 'old', packedText: '本次任务', error: setHostError.mock.lastCall?.[0],
    });
    activeSessionIdRef.current = 'b';
    mounted.update(<Harness />);
    await mounted.settle();
    expect(current.blockedSend).toBeNull();
    expect(sendMessage).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});

it('普通交还提供双选，急停只允许解除', () => {
  expect(resolveHandbackActions('emergency_stop')).toEqual({
    kind: 'clear_emergency', primaryVariant: 'secondary', showHandbackOnly: false,
  });
  for (const reason of [null, undefined, 'takeover']) {
    expect(resolveHandbackActions(reason)).toEqual({
      kind: 'handback', primaryVariant: 'primary', showHandbackOnly: true, autoResumeOnClose: false,
    });
  }
});

const failed = { status: 'failed', agentName: '检索员', taskSummary: '查看日志' } as const;
it('运行中重连，已完成不操作，仅明确安全的只读步骤首轮允许自动重试', () => {
  expect(classifySubagentRecovery({ ...failed, status: 'running' })).toMatchObject({
    action: 'reconnect', labelKey: 'team.subagentReconnect', allowAutoResume: false,
  });
  expect(classifySubagentRecovery({ ...failed, status: 'done' })).toMatchObject({
    action: 'none', allowAutoResume: false,
  });
  expect(classifySubagentRecovery(failed, { readOnlySafeStep: true })).toMatchObject({
    action: 'auto_retry_readonly', riskLevel: 'readonly', allowAutoResume: true,
    labelKey: 'team.subagentAutoRetryReadonly', subject: '检索员', progress: '查看日志',
  });
});

it('有费用、写入、待审批、结果未知或已重试都转人工核对', () => {
  for (const opts of [{}, { readOnlySafeStep: true, autoRetriedCount: 1 },
    { readOnlySafeStep: true, hasPendingApproval: true }, { readOnlySafeStep: true, errorText: '结果未知' }]) {
    expect(classifySubagentRecovery(failed, opts)).toMatchObject({
      action: 'review_and_continue', riskLevel: 'unknown', allowAutoResume: false,
    });
  }
  expect(classifySubagentRecovery({ ...failed, taskSummary: '写入文件' }, { readOnlySafeStep: true }))
    .toMatchObject({ action: 'review_and_continue', riskLevel: 'write_or_cost', allowAutoResume: false });
  for (const errorText of ['写入中断', '额外费用', 'payment pending']) {
    expect(classifySubagentRecovery(failed, { errorText, readOnlySafeStep: true })).toMatchObject({
      action: 'review_and_continue', riskLevel: 'write_or_cost', allowAutoResume: false,
    });
  }
});

it('停止、拒绝和过期不能通过只读标记恢复', () => {
  for (const flag of ['manualStopped', 'approvalDenied', 'expired']) {
    expect(classifySubagentRecovery(failed, { [flag]: true, readOnlySafeStep: true })).toMatchObject({
      action: 'manual_restart', allowAutoResume: false,
    });
  }
  expect(classifySubagentRecovery({ ...failed, status: 'stopped' })).toMatchObject({
    action: 'manual_restart', allowAutoResume: false,
  });
});

it('只复用同一运行或非空子会话，不覆盖其他专员', () => {
  const tab = { kind: 'subagent-session', selectedSubagentRunId: 'a', selectedSubagentSessionId: 'c' };
  const tabs = [{ ...tab, kind: 'chat' }, { ...tab, selectedSubagentRunId: 'b', selectedSubagentSessionId: '' }, tab];
  expect(findExistingSubagentTab(tabs, { id: 'a' })).toBe(tab);
  expect(findExistingSubagentTab(tabs, { id: 'd', childSessionId: 'c' })).toBe(tab);
  expect(findExistingSubagentTab(tabs, { id: 'd', childSessionId: '' })).toBeNull();
  expect(controllerSource).toContain('findExistingSubagentTab(workbenchTabsRef.current, run)');
  expect(pipeline).not.toMatch(/reuse:\s*['"]kind['"]/);
  expect(controllerSource).not.toMatch(/reuse:\s*['"]kind['"]/);
});

it('中断结果卡只打开对应任务，无打开入口时明确提示人工确认', () => {
  const run: SubagentRunRecord = {
    ...failed, id: 'r', childSessionId: 'child', parentSessionId: 'p', tier: 'persistent',
    agentSlug: 'reader', promotedSlug: null, suggestPromote: false, errorMessage: '有额外费用',
    createdAt: '', updatedAt: '',
  };
  const message = makeMessage({ id: 'msg', sessionId: 'p', turnId: 't', role: 'tool', toolName: 'subagent' });
  const open = vi.fn();
  const card = mountReactTree(<SubagentToolResultCard message={message} liveRun={run} onOpenSession={open} />);
  try {
    const [button] = findElements(card.tree, el => el.type === 'button' &&
      el.props['data-subagent-recovery-action'] === 'review_and_continue');
    expect(extractNodeText(button)).toContain('核对并继续');
    expect(open).not.toHaveBeenCalled();
    (button.props.onClick as () => void)();
    expect(open).toHaveBeenCalledWith(run);
    card.update(<SubagentToolResultCard message={message} liveRun={run} />);
    expect(extractNodeText(card.tree)).toContain('请核对上次执行结果');
    expect(open).toHaveBeenCalledOnce();
  } finally {
    card.unmount();
  }
});

it('主窗侧聊两个入口优先走右栏，仅独立窗口回退弹层', () => {
  expect(app.match(/<SideConversationPanel\s+onOpenSubagentSession=\{handleOpenSubagentSession\}/g)).toHaveLength(2);
  expect(side).toContain('onOpenSubagentSession={onOpenSubagentSession ?? setOpenedSubagent}');
  expect(side).toMatch(/if \(onOpenSubagentSession\) onOpenSubagentSession\(run\);\s*else setOpenedSubagent\(run\)/);
});

it('子代理手停/拒绝/过期优先于运行中重连，拒绝/超时/停止文本也归手动重启', () => {
  for (const opts of [{ manualStopped: true }, { approvalDenied: true }, { expired: true }]) {
    expect(classifySubagentRecovery({ ...failed, status: 'running' }, { ...opts, readOnlySafeStep: true }))
      .toMatchObject({ action: 'manual_restart', allowAutoResume: false });
  }
  for (const errorMessage of ['用户拒绝了写文件审批', '授权被拒绝', '审批超时未答', '用户停止运行', 'APPROVAL_DENIED']) {
    expect(classifySubagentRecovery({ ...failed, errorMessage }, { readOnlySafeStep: true, errorText: null }))
      .toMatchObject({ action: 'manual_restart', allowAutoResume: false });
  }
  expect(classifySubagentRecovery(failed, { readOnlySafeStep: true, autoRetriedCount: 0 }).allowAutoResume).toBe(true);
  expect(classifySubagentRecovery(failed, { readOnlySafeStep: true, autoRetriedCount: 1 }).allowAutoResume).toBe(false);
});

function makeRun(overrides: Partial<SubagentRunRecord>): SubagentRunRecord {
  return {
    id: 'r1', parentSessionId: 'p1', childSessionId: 'c1', tier: 'ephemeral', agentSlug: null,
    agentName: '检索员', taskSummary: '查看登录日志', status: 'failed', suggestPromote: false,
    promotedSlug: null, errorMessage: null, createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z', ...overrides,
  };
}

it('子代理详情页显示主体与进度：重连只订事件不发请求，核对并继续须确认后才发一次', async () => {
  const ensureSessionEvents = vi.fn(async () => undefined);
  const resume = vi.fn(async (_input: { sessionId: string; text?: string }) => ({ continuedTurn: null }));
  const send = vi.fn(async () => ({}));
  browserFixture.activeEnv = new FakeBrowserEnv({ ensureSessionEvents, resume, send });
  const onRefreshApprovals = vi.fn();

  const running = makeRun({ id: 'run-live', status: 'running', taskSummary: '追踪线上接口超时原因' });
  const liveMounted = mountReactTree(
    <SubagentSessionTabView run={running} workspaceRoot="/ws" approvals={[]}
      onRefreshApprovals={onRefreshApprovals} onStopRun={() => undefined} />,
  );
  try {
    const [button] = findElements(liveMounted.tree, el => el.type === 'button' &&
      el.props['data-subagent-recovery-action'] === 'reconnect');
    expect(extractNodeText(button)).toContain('重新连接');
    expect(extractNodeText(liveMounted.tree)).toContain('追踪线上接口超时原因');
    expect(extractNodeText(liveMounted.tree)).toContain('检索员');
    (button.props.onClick as () => void)();
    (button.props.onClick as () => void)();
    await liveMounted.settle();
    expect(ensureSessionEvents).toHaveBeenCalledWith('c1');
    expect(resume).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  } finally {
    liveMounted.unmount();
  }

  const risky = makeRun({ id: 'run-write', status: 'failed', errorMessage: '写入中断，结果未知', taskSummary: '更新配置' });
  const mounted = mountReactTree(
    <SubagentSessionTabView run={risky} workspaceRoot="/ws" approvals={[]}
      onRefreshApprovals={onRefreshApprovals} onStopRun={() => undefined} />,
  );
  try {
    expect(extractNodeText(mounted.tree)).toContain('核对并继续');
    expect(extractNodeText(mounted.tree)).toContain('更新配置');
    expect(extractNodeText(mounted.tree)).toContain('写入或费用');
    const [actionButton] = findElements(mounted.tree, el => el.type === 'button' &&
      el.props['data-subagent-recovery-action'] === 'review_and_continue');
    (actionButton.props.onClick as () => void)();
    mounted.flush();
    expect(resume).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(findElements(mounted.tree, el => el.type === 'textarea')).toHaveLength(1);

    const [confirm] = findElements(mounted.tree, el => el.type === 'button' &&
      el.props['data-subagent-confirm-send'] === true);
    (confirm.props.onClick as () => void)();
    (confirm.props.onClick as () => void)();
    await mounted.settle();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'c1' });
    expect(typeof resume.mock.calls[0]?.[0].text).toBe('string');
    expect(send).not.toHaveBeenCalled();
    expect(findElements(mounted.tree, el => el.props['data-subagent-recovery-banner'] !== undefined)).toHaveLength(0);
  } finally {
    mounted.unmount();
  }
});

it('子代理手动重启按钮首次点击只展开核对输入，取消与确认前均不发模型请求', async () => {
  const resume = vi.fn(async () => ({}));
  const send = vi.fn(async () => ({}));
  browserFixture.activeEnv = new FakeBrowserEnv({ resume, send, ensureSessionEvents: async () => undefined });
  const stopped = makeRun({ id: 'run-stop', status: 'stopped', taskSummary: '整理发布说明', errorMessage: '用户停止运行' });
  const mounted = mountReactTree(
    <SubagentSessionTabView run={stopped} workspaceRoot="/ws" approvals={[]}
      onRefreshApprovals={() => undefined} onStopRun={() => undefined} />,
  );
  try {
    const [button] = findElements(mounted.tree, el => el.type === 'button' &&
      el.props['data-subagent-recovery-action'] === 'manual_restart');
    expect(extractNodeText(button)).toContain('重新发起');
    (button.props.onClick as () => void)();
    mounted.flush();
    expect(resume).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    const cancel = findElements(mounted.tree, el => el.type === 'button' && extractNodeText(el) === '取消')[0];
    (cancel.props.onClick as () => void)();
    mounted.flush();
    expect(findElements(mounted.tree, el => el.type === 'textarea')).toHaveLength(0);
    expect(resume).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});

it('同一子会话多条 run 时按页签绑定的 runId 精确解析，兜底取最新而非最早 run', () => {
  const r1 = makeRun({ id: 'r1', childSessionId: 'c1', taskSummary: '第一轮', status: 'done' });
  const r2 = makeRun({ id: 'r2', childSessionId: 'c1', taskSummary: '第二轮', status: 'failed' });
  const r3 = makeRun({ id: 'r3', childSessionId: 'c1', taskSummary: '第三轮', status: 'running' });
  const runs = [r1, r2, r3];
  expect(resolveSubagentRunForTab(runs, { selectedSubagentRunId: 'r2', selectedSubagentSessionId: 'c1' })).toBe(r2);
  expect(resolveSubagentRunForTab(runs, { selectedSubagentSessionId: 'c1' })).toBe(r3);
  expect(resolveSubagentRunForTab(runs, { selectedSubagentRunId: 'missing', selectedSubagentSessionId: 'c1' })).toBe(r3);
  expect(resolveSubagentRunForTab(runs, { selectedSubagentSessionId: 'other-child' })).toBeNull();
});

function makeTab(id: string, runId: string, childSessionId: string): WorkbenchTabState {
  return {
    id, kind: 'subagent-session', pane: 'primary', title: runId,
    selectedFilePath: null, selectedTurnId: null, selectedSubagentRunId: runId,
    selectedSubagentSessionId: childSessionId, dirty: false, ptyId: null,
    detachedWindowId: null, sessionId: 'p1',
  };
}

it('子任务页签连点去重、重复点击定位已有页签、专员 B 不覆盖专员 A、同子会话新轮次原位更新', async () => {
  let layoutRev = 1;
  const baseLayout = createEmptyWorkbenchLayout();
  const addTabCalls: Array<Record<string, unknown>> = [];
  let releaseAdd!: () => void;
  const firstGate = new Promise<void>(resolve => { releaseAdd = resolve; });
  let blockFirst = true;
  const workbenchLayoutAddTab = vi.fn(async (input: Record<string, unknown>) => {
    addTabCalls.push(input);
    if (blockFirst) { blockFirst = false; await firstGate; }
    const id = `tab-${addTabCalls.length}`;
    const newTab = {
      ...makeTab(id, String(input.selectedSubagentRunId ?? ''), String(input.selectedSubagentSessionId ?? '')),
      pane: (input.pane as 'primary') ?? 'primary',
    };
    layoutRev += 1;
    return { ...baseLayout, revision: layoutRev, main: { ...baseLayout.main, open: true, activePrimaryTabId: id, tabs: [...baseLayout.main.tabs, newTab] } };
  });
  const workbenchLayoutSelectTab = vi.fn(async () => baseLayout);
  const workbenchLayoutPatchMain = vi.fn(async () => baseLayout);
  const workbenchLayoutFocusWindow = vi.fn(async () => baseLayout);
  browserFixture.activeEnv = new FakeBrowserEnv({
    workbenchLayoutGet: async () => baseLayout,
    workbenchLayoutAddTab, workbenchLayoutSelectTab, workbenchLayoutPatchMain, workbenchLayoutFocusWindow,
    subagentSubscribe: () => () => undefined,
  });

  const runA = makeRun({ id: 'run-a', childSessionId: 'child-a', agentName: '专员A' });
  const runB = makeRun({ id: 'run-b', childSessionId: 'child-b', agentName: '专员B' });
  const runBNext = makeRun({ id: 'run-b2', childSessionId: 'child-b', agentName: '专员B', taskSummary: '第二轮任务' });
  const workbenchTabsRef = { current: [] as WorkbenchTabState[] };
  let controller!: ReturnType<typeof useCollaborationController>;
  let currentRuns = [runA, runB, runBNext];
  function Harness() {
    controller = useCollaborationController(
      { settings: { reducedMotion: false }, workbenchOpen: false, workbenchTabsRef } as unknown as Parameters<typeof useCollaborationController>[0],
      { setHostError: () => undefined, activeSessionId: 'p1', toast: null, activeWorkspaceRoot: '/ws',
        activeSession: { id: 'p1', kind: 'main', permissionMode: 'full' },
        sessions: [{ id: 'p1', workspaceRoot: '/ws' }] } as unknown as Parameters<typeof useCollaborationController>[1],
      { teamSnapshot: { team: null, status: null }, teamHostAvailable: false, setModelOptions: () => undefined,
        modelOptions: [], subagentSnapshot: { runs: currentRuns, usage: null, approvals: [], loaded: true, error: null, refresh: () => undefined },
        refreshSubagentProfiles: () => undefined, setStoppingSubagentRunId: () => undefined,
        stoppingSubagentRunId: null } as unknown as Parameters<typeof useCollaborationController>[2],
      { handleOpenTeamBoard: () => undefined, handleOpenFileDiff: () => undefined } as unknown as Parameters<typeof useCollaborationController>[3],
    );
    return null;
  }
  const mounted = mountReactTree(<Harness />);
  try {
    controller.handleOpenSubagentSession(runA);
    controller.handleOpenSubagentSession(runA);
    expect(workbenchLayoutAddTab).toHaveBeenCalledTimes(1);
    releaseAdd();
    await mounted.settle();
    workbenchTabsRef.current = [makeTab('tab-1', runA.id, runA.childSessionId)];

    controller.handleOpenSubagentSession(runB);
    await mounted.settle();
    expect(workbenchLayoutAddTab).toHaveBeenCalledTimes(2);
    expect(addTabCalls[1]).toMatchObject({ selectedSubagentRunId: runB.id, reuse: null, sessionId: 'p1' });
    expect('replaceTabId' in addTabCalls[1]).toBe(false);

    workbenchTabsRef.current = [
      makeTab('tab-1', runA.id, runA.childSessionId),
      makeTab('tab-2', runB.id, runB.childSessionId),
    ];
    mounted.update(<Harness />);
    controller.handleOpenSubagentSession(runB);
    await mounted.settle();
    expect(workbenchLayoutSelectTab).toHaveBeenCalledWith('tab-2', 'primary');
    expect(workbenchLayoutAddTab).toHaveBeenCalledTimes(2);

    controller.handleOpenSubagentSession(runBNext);
    await mounted.settle();
    expect(workbenchLayoutAddTab).toHaveBeenCalledTimes(3);
    expect(addTabCalls[2]).toMatchObject({ replaceTabId: 'tab-2', selectedSubagentRunId: runBNext.id, reuse: null });

    workbenchTabsRef.current = [
      makeTab('tab-1', runA.id, runA.childSessionId),
      { ...makeTab('tab-2', runBNext.id, runBNext.childSessionId), title: runBNext.agentName },
    ];
    currentRuns = [runB, runBNext];
    mounted.update(<Harness />);
    await mounted.settle();
    const renderedView = controller.renderSubagentSession(workbenchTabsRef.current[1]!);
    const viewTree = mountReactTree(renderedView as React.ReactElement);
    try {
      expect(findElements(viewTree.tree, el => el.props['data-subagent-session-tab'] === runBNext.id)).toHaveLength(1);
      expect(extractNodeText(viewTree.tree)).toContain('第二轮任务');
    } finally {
      viewTree.unmount();
    }
  } finally {
    mounted.unmount();
  }
});

it('未建会话首发预检失败写入新建态 blockedSend，切项目即清除', async () => {
  const createSession = vi.fn(async () => ({ id: 'never-created' }));
  browserFixture.activeEnv = new FakeBrowserEnv({
    listSessions: async () => [], createSession, commandResolve: async () => ({ ok: true, data: { matched: false } }),
    commandListOverview: async () => ({ workspaceRoot: '/ws', commands: [] }),
  });
  const activeSessionIdRef = { current: null as string | null };
  let activeProjectId = 'proj-1';
  const setHostError = vi.fn();
  let current!: ReturnType<typeof useComposerPipeline>;
  function Harness() {
    const args = [
      { appInfo: { defaultWorkspaceDir: '/ws' } },
      { activeSessionIdRef, activeSessionId: activeSessionIdRef.current, activeProjectId, projects: [], setHostError,
        activeDetailRef: { current: null }, refreshQueueSnapshot: async () => undefined,
        appMountedRef: { current: true }, appInstanceTokenRef: { current: {} }, hostErrorRef: { current: null },
        setActiveProjectId: () => undefined, setSessions: () => undefined, setActiveSessionId: () => undefined,
        setActiveDetail: () => undefined, toast: null, activeWorkspaceRoot: '/ws', sessionLoading: false },
      { collaborationDrafts: {}, setCollaborationDraft: () => null },
      { newSessionComposerHandleRef: { current: null }, composerHandleRef: { current: null } },
      { activeInitialRecoveryClaimRef: { current: null }, activeNewSessionRecoveryClaimRef: { current: null },
        activeNewSessionDraftAttClaimRef: { current: null }, newSessionCreatingCountRef: { current: 0 },
        newSessionDraftTouchedRef: { current: false }, setNewSessionDraft: () => undefined,
        newSessionDraftRef: { current: '' }, liveNewSessionDraftAttachmentPathsRef: { current: [] },
        newSessionDraftPendingFlushRef: { current: false }, sessionDraftsRef: { current: {} }, setSessionDrafts: () => undefined },
      { assertModelChoiceCurrent: () => undefined, resolveSelectedModel: () => ({ providerId: 'p1', modelId: 'm1', hasKey: false }),
        executeSlashAction: async () => undefined, handleOpenTeamBoard: () => undefined, orchestratorPicker: null,
        newSessionOrchestratorPhase: null, setNewSessionOrchestratorPhase: () => undefined },
    ] as unknown as Parameters<typeof useComposerPipeline>;
    current = useComposerPipeline(...args);
    return null;
  }
  const mounted = mountReactTree(<Harness />);
  try {
    await expect(current.handleCreateAndSend('未建会话原始任务')).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    mounted.flush();
    expect(current.blockedSend).toMatchObject({ sessionId: null, projectId: 'proj-1', packedText: '未建会话原始任务' });
    expect(createSession).not.toHaveBeenCalled();

    activeProjectId = 'proj-2';
    mounted.update(<Harness />);
    await mounted.settle();
    expect(current.blockedSend).toBeNull();
  } finally {
    mounted.unmount();
  }
});

function makeDetail(sessionId: string, turns: Turn[] = [], status: SessionStatus = 'idle'): SessionDetail {
  return {
    session: { id: sessionId, status }, turns,
  } as unknown as SessionDetail;
}

function makeConfigInput(overrides: Partial<ConfigRecoveryControllerInput> = {}): ConfigRecoveryControllerInput {
  const activeDetail = overrides.activeDetail ?? makeDetail('sess-a');
  return {
    activeSessionId: 'sess-a',
    activeProjectId: 'proj-1',
    activeDetail,
    activeSessionStatus: 'idle',
    activeDetailRef: { current: activeDetail },
    activeSessionIdRef: { current: 'sess-a' },
    blockedSend: null,
    clearBlockedSend: () => undefined,
    targetModelReady: false,
    worktreeCleaned: false,
    handleUpdateSettings: async () => true,
    refreshProvidersAndModels: async () => undefined,
    sendInActiveSession: async () => ({}),
    createAndSendNewSession: async () => ({}),
    retryTurn: () => Promise.resolve(),
    closeSettings: () => undefined,
    prepareNewSessionDraft: () => undefined,
    ...overrides,
  };
}

function mountConfigController(initial: ConfigRecoveryControllerInput) {
  let current!: ReturnType<typeof useConfigRecoveryController>;
  let props = initial;
  function Harness(p: ConfigRecoveryControllerInput) {
    current = useConfigRecoveryController(p);
    return null;
  }
  const mounted = mountReactTree(<Harness {...props} />);
  return {
    get current() { return current; },
    update(next: Partial<ConfigRecoveryControllerInput>) {
      props = { ...props, ...next };
      mounted.update(<Harness {...props} />);
    },
    flush: () => mounted.flush(),
    settle: () => mounted.settle(),
    unmount: () => mounted.unmount(),
  };
}

it('配置恢复状态机：新会话阻塞未生效禁用、保存/刷新失败不亮、无关设置保存不误亮、生效后保存不自动续跑，三入口点击只发一次原提示词与附件', async () => {
  let deferredResolve!: (value: unknown) => void;
  const pendingCreate = new Promise<unknown>(resolve => { deferredResolve = resolve; });
  const createAndSendNewSession = vi.fn(() => pendingCreate);
  const sendInActiveSession = vi.fn(async () => ({}));
  const closeSettings = vi.fn();
  const clearBlockedSend = vi.fn();
  const prepareNewSessionDraft = vi.fn();
  let targetReady = false;
  let saveResult = false;

  const handleUpdateSettings = vi.fn(async () => saveResult);
  const refreshProvidersAndModels = vi.fn(async () => undefined);
  const blockedSend: BlockedSendRecord = {
    sessionId: null, projectId: 'proj-1', error: new Error('missing key'),
    packedText: '新会话首发原文', attachments: [{ path: '/ws/a.txt', kind: 'text', name: 'a.txt', sha256: 'sha-a' }],
  };
  const input = makeConfigInput({
    activeSessionId: null, activeProjectId: 'proj-1', activeDetail: null, activeSessionStatus: null,
    activeDetailRef: { current: null }, activeSessionIdRef: { current: null },
    blockedSend, clearBlockedSend, createAndSendNewSession, sendInActiveSession, closeSettings, prepareNewSessionDraft,
    handleUpdateSettings, refreshProvidersAndModels,
  });
  const harness = mountConfigController(input);
  const targetGetter = () => harness.update({ targetModelReady: targetReady });
  try {
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: false });

    expect(await harness.current.saveSettings(DEFAULT_HOST_APP_SETTINGS)).toBe(false);
    harness.flush();
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: false });

    saveResult = true;
    expect(await harness.current.saveSettings(DEFAULT_HOST_APP_SETTINGS)).toBe(true);
    targetGetter();
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: false });

    await harness.current.refreshProvidersForRecovery();
    targetGetter();
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: false });
    expect(createAndSendNewSession).not.toHaveBeenCalled();
    expect(closeSettings).not.toHaveBeenCalled();

    targetReady = true;
    targetGetter();
    await harness.current.refreshProvidersForRecovery();
    targetGetter();
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: true });
    expect(createAndSendNewSession).not.toHaveBeenCalled();
    expect(closeSettings).not.toHaveBeenCalled();

    const firstContinue = harness.current.continueOriginal;
    firstContinue(true);
    firstContinue(true);
    firstContinue(false);
    harness.flush();
    expect(createAndSendNewSession).toHaveBeenCalledTimes(1);
    expect(createAndSendNewSession.mock.calls[0]).toEqual([
      '新会话首发原文',
      [{ path: '/ws/a.txt', kind: 'text', name: 'a.txt', sha256: 'sha-a' }],
    ]);
    expect(closeSettings).toHaveBeenCalledTimes(1);
    expect(clearBlockedSend).toHaveBeenCalled();
    expect(prepareNewSessionDraft).toHaveBeenCalledWith('新会话首发原文');
    expect(harness.current.configRecovery.ready).toBe(false);

    deferredResolve({});
    await harness.settle();
    expect(sendInActiveSession).not.toHaveBeenCalled();
  } finally {
    harness.unmount();
  }
});

it('配置恢复状态机：宿主失败轮错误对象识别、失败后不丢提示、切会话清除且过期回调不误发到 B 会话，已有失败轮按原轮重试一次', async () => {
  let releaseRetry!: (value?: unknown) => void;
  const retryPromise = new Promise<unknown>(resolve => { releaseRetry = resolve; });
  const retryTurn = vi.fn(() => retryPromise.then(() => undefined));
  const sendInActiveSession = vi.fn(async () => ({}));
  const turn: Turn = {
    ...makeTurn('turn-failed-a', 'sess-a', 'failed'),
    error: {
      code: 'VALIDATION_ERROR', message: '未配置供应商 prov1 的 API Key，无法发起模型请求',
      detail: null, displayMessage: '未配置供应商 prov1 的 API Key，无法发起模型请求', recoverable: true,
    },
  };
  const detailA = makeDetail('sess-a', [turn]);
  let targetReady = false;
  const saveOk = false;
  const handleUpdateSettings = vi.fn(async () => saveOk);
  const refreshProvidersAndModels = vi.fn(async () => undefined);
  const input = makeConfigInput({
    activeDetail: detailA, activeDetailRef: { current: detailA }, targetModelReady: targetReady,
    handleUpdateSettings, refreshProvidersAndModels, retryTurn, sendInActiveSession,
  });
  const harness = mountConfigController(input);
  try {
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: false });

    expect(await harness.current.saveSettings(DEFAULT_HOST_APP_SETTINGS)).toBe(false);
    harness.flush();
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: false });

    targetReady = true;
    harness.update({ targetModelReady: true });
    await harness.current.refreshProvidersForRecovery();
    harness.flush();
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: true });

    const staleContinueA = harness.current.continueOriginal;
    const detailB = makeDetail('sess-b');
    harness.update({
      activeSessionId: 'sess-b', activeDetail: detailB,
      activeDetailRef: { current: detailB }, activeSessionIdRef: { current: 'sess-b' }, targetModelReady: true,
    });
    expect(harness.current.configRecovery.visible).toBe(false);
    staleContinueA(false);
    harness.flush();
    expect(retryTurn).not.toHaveBeenCalled();
    expect(sendInActiveSession).not.toHaveBeenCalled();

    harness.update({
      activeSessionId: 'sess-a', activeDetail: detailA,
      activeDetailRef: { current: detailA }, activeSessionIdRef: { current: 'sess-a' }, targetModelReady: true,
    });
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: false });

    await harness.current.refreshProvidersForRecovery();
    harness.flush();
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: true });

    const readyContinue = harness.current.continueOriginal;
    readyContinue(false);
    readyContinue(false);
    harness.flush();
    expect(retryTurn).toHaveBeenCalledTimes(1);
    expect(retryTurn).toHaveBeenCalledWith('turn-failed-a');
    expect(sendInActiveSession).not.toHaveBeenCalled();

    releaseRetry();
    await harness.settle();
  } finally {
    harness.unmount();
  }
});

it('配置恢复状态机：已有会话未受理 blockedSend 重发带原提示词与附件且不误关设置', async () => {
  const sendInActiveSession = vi.fn(async () => ({}));
  const closeSettings = vi.fn();
  const blockedSend: BlockedSendRecord = {
    sessionId: 'sess-a', turnId: undefined, error: new Error('PROVIDER_NOT_CONFIGURED'),
    packedText: '已有会话未受理原文', attachments: [{ path: '/ws/b.png', kind: 'image', name: 'b.png', sha256: 's' }],
  };
  const detail = makeDetail('sess-a');
  const harness = mountConfigController(makeConfigInput({
    activeDetail: detail, activeDetailRef: { current: detail }, blockedSend,
    targetModelReady: true, sendInActiveSession, closeSettings,
  }));
  try {
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: false });
    await harness.current.refreshProvidersForRecovery();
    harness.flush();
    expect(harness.current.configRecovery).toMatchObject({ visible: true, ready: true });
    harness.current.continueOriginal(false);
    harness.flush();
    expect(sendInActiveSession).toHaveBeenCalledTimes(1);
    expect(sendInActiveSession).toHaveBeenCalledWith('已有会话未受理原文', blockedSend.attachments);
    expect(closeSettings).not.toHaveBeenCalled();
    await harness.settle();
  } finally {
    harness.unmount();
  }
});
