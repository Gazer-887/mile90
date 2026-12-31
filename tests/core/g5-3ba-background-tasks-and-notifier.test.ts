import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { BackgroundTaskManager } from '../../src/core/tools/background-tasks.js';
import { HostAppRuntime } from '../../src/host/app-runtime.js';
import { registerBackgroundTaskHandlers } from '../../src/host/ipc/background-tasks.js';
import type { IpcTargetWebContents } from '../../src/host/ipc/registration.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { createDesktopNotifier } from '../../src/main/desktop-notifier.js';
import { attachSubagentIpcToService } from '../../src/host/ipc/service-attachments.js';
import { vaultBindings, type DesktopVaultActions } from '../../src/host/ipc/vault.js';
import { createCoordinatorSession, createIpcTestHarness } from '../host/ipc-test-harness.js';
import type {
  ApprovalRequest, BackgroundTaskChangeEvent, ErrorInfo, RunEvent, SubagentPendingApproval,
  Team, TeamPendingApproval, Turn,
} from '../../src/shared/contracts.js';
import type { VaultCredentialRequest as VaultReq } from '../../src/shared/vault.js';

const secret = 'sk-' + 'x'.repeat(20);
function start(manager: BackgroundTaskManager, sessionId: string) {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
  const { taskId } = manager.register({ sessionId, command: 'echo ' + secret, shell: 'cmd', cwd: '.', child: child as unknown as ChildProcess });
  return { child, taskId };
}

describe('后台只读任务', () => {
  it('单个监听异常不阻断收尾，错误、关闭和主动终止共用一次闸门', () => {
    const manager = new BackgroundTaskManager();
    const wake = vi.fn();
    manager.attachFinishedListener(wake);
    const events: BackgroundTaskChangeEvent[] = [];
    manager.subscribe(() => { throw new Error('listener'); });
    const off = manager.subscribe(event => events.push(event));
    const a = start(manager, 'a');
    a.child.emit('error', new Error('exit'));
    a.child.emit('close', 1);
    const b = start(manager, 'b');
    manager.kill(b.taskId);
    b.child.emit('close', null);
    const c = start(manager, 'c');
    manager.disposeAll();
    c.child.emit('close', null);
    off();
    start(manager, 'd');
    expect(events.map(e => [e.type, e.status])).toEqual([
      ['started', 'running'], ['finished', 'exited'], ['started', 'running'],
      ['finished', 'killed'], ['started', 'running'],
    ]);
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(wake).toHaveBeenCalledTimes(2);
    expect(wake.mock.calls.map(([e]) => e.taskId)).toEqual([a.taskId, b.taskId]);
  });

  it('主会话只合并直属子代理，侧聊和兄弟会话不能跨域读取', () => {
    const manager = new BackgroundTaskManager();
    const runtime: HostAppRuntime = Object.assign(Object.create(HostAppRuntime.prototype), {
      backgroundTasks: manager,
      storage: { listSubagentRuns: (id: string) => id === 'main'
        ? [{ childSessionId: 'agent', agentName: '助手' }, { childSessionId: null }] : [] },
    });
    const own = start(manager, 'main');
    const agent = start(manager, 'agent');
    const other = start(manager, 'other');
    const side = start(manager, 'side');
    own.child.emit('close', 0);
    agent.child.stdout.emit('data', 'old\nresult ' + secret);
    agent.child.stderr.emit('data', 'error ' + secret);
    const rows = runtime.listScopedBackgroundTasks('main');
    expect(rows.map(r => r.taskId)).toEqual([agent.taskId, own.taskId]);
    expect(rows[0]).toMatchObject({ ownerSessionId: 'main', sourceLabel: '助手', sourceKind: 'subagent' });
    expect(rows[0]).not.toHaveProperty('cwd');
    expect(rows[1]).toMatchObject({ sourceKind: 'session', sourceLabel: null });
    expect(runtime.listScopedBackgroundTasks('side').map(r => r.taskId)).toEqual([side.taskId]);
    expect(runtime.listScopedBackgroundTasks('other').map(r => r.taskId)).toEqual([other.taskId]);
    const detail = runtime.getBackgroundTaskTail({ sessionId: 'main', taskId: agent.taskId, tailLines: 0 });
    expect(detail.stdoutTail).toContain('result [REDACTED');
    expect(detail.stderrTail).toContain('error [REDACTED');
    expect(detail.stdoutTruncated).toBe(true);
    expect(JSON.stringify(detail)).not.toContain(secret);
    for (const [sessionId, taskId] of [['side', agent.taskId], ['main', other.taskId], ['agent', own.taskId]] as const) {
      expect(() => runtime.getBackgroundTaskTail({ sessionId, taskId })).toThrow();
    }
  });

  it('IPC 缺服务明确拒绝，严格校验参数，清理窗口后不再投递', () => {
    const handlers = new Map<string, (wc: IpcTargetWebContents, arg: unknown) => unknown>();
    const wc = { id: 1, send: vi.fn() } as unknown as IpcTargetWebContents;
    const manager = new BackgroundTaskManager();
    const register = (backgroundTasks?: object) => registerBackgroundTaskHandlers(
      (key, handler) => handlers.set(key, handler), (schema, raw) => schema.parse(raw),
      { hostActions: { backgroundTasks }, getWindowWebContents: () => wc } as Parameters<typeof registerBackgroundTaskHandlers>[2],
    );
    const call = (key: string, input?: unknown) => handlers.get(key)!(wc, input);
    register().dispose();
    expect(handlers.size).toBe(4);
    for (const key of handlers.keys()) expect(() => call(key)).toThrowError(expect.objectContaining({ code: 'UNSUPPORTED' }));
    const pump = register({
      subscribeBackgroundTasks: manager.subscribe.bind(manager),
      listScopedBackgroundTasks: () => [], getBackgroundTaskTail: vi.fn(),
    });
    expect(call(IPC_CHANNELS.BACKGROUND_TASKS_LIST, { sessionId: 'a' })).toEqual([]);
    expect(() => call(IPC_CHANNELS.BACKGROUND_TASKS_LIST, { sessionId: 'a', extra: true })).toThrow();
    for (const extra of [{ tailLines: 201 }, { tailLines: 0 }, { kill: true }]) {
      expect(() => call(IPC_CHANNELS.BACKGROUND_TASKS_TAIL, { sessionId: 'a', taskId: 'b', ...extra })).toThrow();
    }
    call(IPC_CHANNELS.BACKGROUND_TASKS_SUBSCRIBE);
    for (let i = 0; i < 16; i++) start(manager, 'a');
    expect(wc.send).toHaveBeenCalledTimes(1);
    pump.cleanupWindow(wc.id);
    for (let i = 0; i < 16; i++) start(manager, 'a');
    expect(wc.send).toHaveBeenCalledTimes(1);
    pump.unsubscribe();
    pump.dispose();
  });
});

function notices() {
  const openSession = vi.fn();
  const show = vi.fn();
  let focused = false;
  let now = 0;
  const settings = { desktopNotifications: true, desktopNotificationSound: false };
  const notifier = createDesktopNotifier({
    show, openSession, isWindowFocused: () => focused, nowMs: () => now,
    getSettings: () => settings,
    getSession: id => ({ id, kind: id === 'main' ? 'main' : 'member', title: id, parentSessionId: 'main' }),
  });
  return { notifier, show, openSession, focus: (v = true) => { focused = v; },
    setEnabled: (v: boolean) => { settings.desktopNotifications = v; }, tick: () => { now += 11000; } };
}

it.each(['approval', 'question', 'vault'])('%s 按请求去重，不吞相邻新请求', kind => {
  const { notifier, show, tick } = notices();
  for (const id of ['a', 'b', 'a', 'b']) {
    if (show.mock.calls.length === 2) tick();
    notifier.handle({ type: kind + '.requested', sessionId: 'main', payload: { request: { id } } } as RunEvent);
  }
  expect(show).toHaveBeenCalledTimes(2);
  if (kind === 'vault') expect(show.mock.calls[0]![0].body).toContain('凭证');
});

it('后台失败只在失焦且开关开启时按任务通知一次，不同失败任务不互相吞，点击回主会话', () => {
  const { notifier, show, openSession, focus, setEnabled, tick } = notices();
  const event: BackgroundTaskChangeEvent = {
    type: 'finished', sessionId: 'agent', taskId: 'a', status: 'exited', exitCode: 1,
    signal: null, startedAt: '', endedAt: '', command: 'cmd',
  };
  const send = notifier.handleBackgroundTask;
  send({ ...event, type: 'started' });
  send({ ...event, status: 'killed' });
  send({ ...event, exitCode: 0 });
  expect(show).not.toHaveBeenCalled();
  send(event);
  send(event); // 同任务重复 finished 不重报
  send({ ...event, taskId: 'b' }); // 同 10s 内第二个不同失败任务仍须通知
  expect(show).toHaveBeenCalledTimes(2);
  show.mock.calls[0]![0].onClick();
  expect(openSession).toHaveBeenCalledWith('main');
  focus();
  send({ ...event, taskId: 'c' }); // 聚焦拦截不消耗 seen：失焦后补发仍能收到
  expect(show).toHaveBeenCalledTimes(2);
  focus(false);
  send({ ...event, taskId: 'c' });
  expect(show).toHaveBeenCalledTimes(3);
  send({ ...event, taskId: 'spawn-err', exitCode: null }); // 启动失败等 exitCode=null 非主动终止仍告警，与上栏标红一致
  expect(show).toHaveBeenCalledTimes(4);
  setEnabled(false);
  send({ ...event, taskId: 'd' });
  expect(show).toHaveBeenCalledTimes(4);
  setEnabled(true);
  send({ ...event, taskId: 'd' });
  expect(show).toHaveBeenCalledTimes(5);
  tick();
  send({ ...event, taskId: 'd' });
  expect(show).toHaveBeenCalledTimes(5);
});

it('审批/提问/凭证 resolved 释放去重键，缺标识回退节流保持 10s', () => {
  const { notifier, show } = notices();
  notifier.handle({ type: 'approval.requested', sessionId: 'main', payload: { request: { id: 'r1' } } } as RunEvent);
  notifier.handle({ type: 'approval.requested', sessionId: 'main', payload: { request: { id: 'r1' } } } as RunEvent);
  expect(show).toHaveBeenCalledTimes(1);
  notifier.handle({ type: 'approval.resolved', sessionId: 'main', payload: { audit: { approvalId: 'r1' } } } as unknown as RunEvent);
  notifier.handle({ type: 'approval.requested', sessionId: 'main', payload: { request: { id: 'r1' } } } as RunEvent);
  expect(show).toHaveBeenCalledTimes(2);
  notifier.handle({ type: 'question.resolved', sessionId: 'main', payload: { requestId: 'q1' } } as RunEvent);
  notifier.handle({ type: 'vault.resolved', sessionId: 'main', payload: { requestId: 'v1' } } as RunEvent);
  expect(show).toHaveBeenCalledTimes(2);
});

const nowIso = new Date().toISOString();
const futureIso = new Date(Date.now() + 60_000).toISOString();
const approvalReq = (id: string, sessionId: string, expiresAt = futureIso): ApprovalRequest => ({
  id, sessionId, turnId: 'turn-x', callId: 'call-x', summary: '运行测试', consequence: '执行命令',
  action: { sessionId, turnId: 'turn-x', callId: 'call-x', toolName: 'run_command', actionType: 'exec', normalizedPath: null,
    cwd: null, command: 'npm test', args: [], beforeContentHash: null, afterContentHash: null, envPolicy: null, actionDigest: 'digest' },
  isProtectedPath: false, isCrossWorkspace: false, sendsToModel: false, requestedAt: nowIso, expiresAt,
});
const vaultReq = (id: string, sessionId: string, windowId: string): VaultReq => ({
  id, sessionId, turnId: 'turn-x', callId: 'call-x', windowId, pageId: 'p', documentId: 'd', targetId: 't',
  origin: 'https://example.invalid', action: 'fill', accounts: [], promptAvailable: true, createdAt: nowIso, expiresAt: futureIso,
});

it('真 IPC：规范快照跨审批/提问/凭证/子代理/团队去重，五类事件双窗广播并在 resolved 后同步消减', async () => {
  const h = createIpcTestHarness();
  try {
    const a = await createCoordinatorSession(h, '主会话A');
    const b = await createCoordinatorSession(h, '主会话B');
    const peer = h.addWindow(202);
    const service = h.runtime.service;
    attachSubagentIpcToService(service, h.runtime.subagentIpc);
    const team: Team = { id: 'team-1', coordinatorSessionId: a.id, title: '团队', teamReadonly: false, createdAt: nowIso, archivedAt: null };
    const rowBase = (approvalId: string, state: SubagentPendingApproval['state']) => ({
      approvalId, toolName: 'run_command', actionType: 'exec' as const, summary: 's', consequence: '', isProtectedPath: false,
      isCrossWorkspace: false, sendsToModel: false, requestedAt: nowIso, expiresAt: futureIso, state, decision: null,
    });
    const subRow = (approvalId: string, state: SubagentPendingApproval['state']): SubagentPendingApproval => ({
      ...rowBase(approvalId, state), runId: 'run-1', parentSessionId: a.id, agentName: '核查员', sessionId: 'child-a',
    });
    const teamRow = (approvalId: string, state: TeamPendingApproval['state']): TeamPendingApproval => ({
      ...rowBase(approvalId, state), teamId: team.id, memberId: 'm-1', memberName: '成员', sessionId: 'member-s',
    });
    const ownApproval = approvalReq('ap-own', a.id);
    const vaultA = vaultReq('v-own', a.id, 'main');
    let ownApprovals = [ownApproval, approvalReq('ap-expired', a.id, new Date(Date.now() - 1_000).toISOString())];
    const questions = [{ id: 'q-own', sessionId: a.id, turnId: 'turn-x', callId: 'c-q', questions: [], createdAt: nowIso, expiresAt: futureIso }];
    vi.spyOn(service, 'listPendingApprovals').mockImplementation(id => id === a.id ? ownApprovals : []);
    vi.spyOn(service, 'listPendingQuestions').mockImplementation(id => id === a.id ? questions : []);
    vi.spyOn(h.runtime.subagentIpc, 'listPendingApprovals').mockImplementation(id =>
      id === a.id ? [subRow('ap-shared', 'pending'), subRow('ap-done', 'resolved')] : []);
    vi.spyOn(h.runtime.teamIpc, 'list').mockReturnValue([team]);
    vi.spyOn(h.runtime.teamIpc, 'listPendingApprovals').mockImplementation(id =>
      id === team.id ? [teamRow('ap-shared', 'pending'), teamRow('ap-member', 'pending'), teamRow('ap-timed', 'timedOut')] : []);
    vaultBindings.set(service, { listPendingRequests: id =>
      id === a.id ? [vaultA, vaultReq('v-detached', a.id, 'win-detached')] : [] } as DesktopVaultActions);

    const expectedA = ['approval:ap-member', 'approval:ap-own', 'approval:ap-shared', 'question:q-own', 'vault:v-detached', 'vault:v-own'];
    const pulled = await h.invoke<Record<string, string[]>>(IPC_CHANNELS.SESSION_ATTENTION_SNAPSHOT);
    expect(pulled.ok).toBe(true);
    if (pulled.ok) expect(pulled.data).toEqual({ [a.id]: expectedA });
    const forged = await h.invoke(IPC_CHANNELS.SESSION_ATTENTION_SNAPSHOT, undefined, {
      sender: { ...h.mainEvent.sender, id: 999 } as IpcTargetWebContents,
    });
    expect(forged.ok).toBe(false);

    const turn = { id: 'turn-x', sessionId: a.id, status: 'completed' } as Turn;
    const base = { sessionId: a.id, turnId: null, callId: null, owner: { kind: 'main' as const, id: null, label: null } };
    service.emitEvent({ ...base, type: 'approval.requested', payload: { request: ownApproval } });
    service.emitEvent({ ...base, type: 'question.requested', payload: { request: questions[0]! } });
    service.emitEvent({ ...base, type: 'vault.requested', payload: { request: vaultA } });
    service.emitEvent({ ...base, type: 'turn.completed', payload: { turn } });
    service.emitEvent({ ...base, type: 'turn.failed', payload: { turn, error: { code: 'INTERNAL_ERROR', message: 'x' } as ErrorInfo } });
    const mainAttention = h.sentEvents.filter(e => e.channel === IPC_CHANNELS.SESSION_ATTENTION_EVENT);
    const peerAttention = peer.sentEvents.filter(e => e.channel === IPC_CHANNELS.SESSION_ATTENTION_EVENT);
    expect(mainAttention).toHaveLength(5);
    expect(peerAttention).toHaveLength(5);
    expect(mainAttention.map(e => (e.payload as { type: string }).type)).toEqual([
      'approval.requested', 'question.requested', 'vault.requested', 'turn.completed', 'turn.failed',
    ]);
    for (const sent of [...mainAttention, ...peerAttention]) {
      expect((sent.payload as { pending: Record<string, string[]> }).pending).toEqual({ [a.id]: expectedA });
    }
    expect(b.id).not.toBe(a.id);

    const earlyApproval = approvalReq('ap-early', a.id);
    service.emitEvent({ ...base, type: 'approval.requested', payload: { request: earlyApproval } });
    const afterEarlyRequest = (h.sentEvents.filter(e => e.channel === IPC_CHANNELS.SESSION_ATTENTION_EVENT).at(-1)!.payload as { pending: Record<string, string[]> }).pending;
    expect(afterEarlyRequest[a.id]).toContain('approval:ap-early');

    ownApprovals = [ownApproval];
    service.emitEvent({ ...base, type: 'approval.resolved', payload: { audit: {
      id: 'au-1', approvalId: 'ap-own', sessionId: a.id, turnId: 'turn-x', callId: 'c', actionDigest: 'd', toolName: 'run_command',
      actionType: 'exec', normalizedPath: null, summary: 's', decision: 'approved', decidedByProcessId: 'p1',
      reason: null, auditOnly: true, requestedAt: nowIso, decidedAt: nowIso,
    } } });
    const afterResolve = (h.sentEvents.filter(e => e.channel === IPC_CHANNELS.SESSION_ATTENTION_EVENT).at(-1)!.payload as { pending: Record<string, string[]> }).pending;
    expect(afterResolve[a.id]).toEqual(['approval:ap-member', 'approval:ap-shared', 'question:q-own', 'vault:v-detached', 'vault:v-own']);

    vi.restoreAllMocks();
  } finally {
    vaultBindings.delete(h.runtime.service);
    vi.restoreAllMocks();
    h.cleanup();
  }
});

it('主进程与路由接线守卫：五类事件入 attention、dispose 先退订再销毁、后台任务只读桥无写接口', () => {
  const routerSource = readFileSync('src/host/ipc-router.ts', 'utf8');
  const lifecycleSource = readFileSync('src/main/desktop-lifecycle.ts', 'utf8');
  const preloadSource = readFileSync('src/preload/index.ts', 'utf8');
  expect(routerSource).toContain('notifySessionListChanged(undefined, { sessionId: event.sessionId, type: event.type }, event)');
  expect(routerSource.indexOf('background.unsubscribe()')).toBeLessThan(routerSource.indexOf('background.dispose()'));
  expect(routerSource).toContain('background.cleanupWindow(webContentsId);');
  for (const s of ["event.type !== 'vault.requested'", 'activeRuntime.backgroundTasks.subscribe', "win.on('closed', unsubscribeTasks)", "win.on('closed', unsubscribeDesktopNotifier)"]) expect(lifecycleSource).toContain(s);
  const bgBlock = preloadSource.slice(preloadSource.indexOf('  subscribeBackgroundTasks,\n  listBackgroundTasks:'), preloadSource.indexOf('  listSessionTimers:'));
  expect(bgBlock).toContain('getBackgroundTaskTail');
  expect(bgBlock).not.toMatch(/kill|sendInput|disposeAll/);
  expect(readFileSync('src/host/ipc/background-tasks.ts', 'utf8')).not.toMatch(/\bkill\b|sendInput|disposeAll/);
});
