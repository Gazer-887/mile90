import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SendMessageInput, Session } from '../../src/shared/contracts';
import { getBridgeOrNull } from '../../src/renderer/src/services/host-bridge';

import { executeCollaborationCommand } from '../../src/renderer/src/services/collaboration-command';
import { sharedSessionWorkspace, sessionWorkspaceKey } from '../../src/renderer/src/services/session-concurrency';
import { DEFAULT_EXTERNAL_CLI_SETTINGS } from '../../src/shared/desktop';

vi.mock('../../src/renderer/src/services/host-bridge', () => ({ getBridgeOrNull: vi.fn() }));
vi.mock('../../src/renderer/src/services/workbench-layout-client', () => ({ addTab: vi.fn(async () => null), focusMain: vi.fn(async () => null) }));

const bridge = {
  createSideSession: vi.fn(), ensureSessionEvents: vi.fn(async () => undefined), send: vi.fn(async (_input: SendMessageInput) => ({ replayed: false })),
  collaborationStart: vi.fn(), teamGetBySession: vi.fn(async () => null),
  getSettings: vi.fn(async () => ({ externalCli: DEFAULT_EXTERNAL_CLI_SETTINGS })),
  externalCliDispatch: vi.fn(), workbenchLayoutAddTab: vi.fn(async () => null), workbenchLayoutFocusMain: vi.fn(async () => null),
};
const model = { providerId: 'fixture-provider', modelId: 'fixture-model' };
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getBridgeOrNull).mockReturnValue(bridge as never);
  bridge.createSideSession.mockResolvedValue({ id: 'side-origin' });
  bridge.collaborationStart.mockResolvedValue({ status: 'ready', session: { id: 'original-session' }, team: null });
  bridge.externalCliDispatch.mockResolvedValue({ taskId: 'local-task' });
});

describe('共享协作命令入口', () => {
  it('/btw 创建并发送原会话的支线，发送失败抛出供输入台保稿', async () => {
    const seen: string[] = [];
    await executeCollaborationCommand('open_btw', { sessionId: 'original-session', workspaceRoot: 'F:/original', text: '核对现场', model }, { onBtwCreated: (parent, side) => seen.push(parent, side) });
    expect(bridge.createSideSession).toHaveBeenCalledWith(expect.objectContaining({ parentSessionId: 'original-session', question: '核对现场' }));
    expect(bridge.send).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'side-origin', text: '核对现场', clearDraft: true }));
    expect(seen).toEqual(['original-session', 'side-origin']);
    bridge.send.mockRejectedValueOnce(new Error('fixture send rejected'));
    await expect(executeCollaborationCommand('open_btw', { sessionId: 'original-session', workspaceRoot: 'F:/original', text: '保留我', model })).rejects.toThrow('fixture send rejected');
  });
  it('分栏与独立窗打开结果页签时不强制展开主窗工作台，主栏维持原行为', async () => {
    const addTabSpy = vi.mocked(bridge.workbenchLayoutAddTab) as unknown as ReturnType<typeof vi.fn>;
    await executeCollaborationCommand('open_team', { sessionId: 'original-session', workspaceRoot: 'F:/original', text: '保留分栏输入区', model }, { keepOriginVisible: true });
    expect(bridge.workbenchLayoutAddTab).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'team', open: false }));
    bridge.getSettings.mockResolvedValueOnce({ externalCli: { ...DEFAULT_EXTERNAL_CLI_SETTINGS, profiles: [{ id: 'fixture-cli', name: '本地夹具', executable: 'fixture-cli.exe', rolePreset: 'reviewer', extraArgs: [], supportsResume: false, envAllowlist: [], enabled: true }] } });
    await executeCollaborationCommand('open_external_cli', { sessionId: 'original-session', workspaceRoot: 'F:/original', text: '保留独立窗输入区', model }, { keepOriginVisible: true });
    expect(bridge.workbenchLayoutAddTab).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'external-cli', open: false }));
    await executeCollaborationCommand('open_team', { sessionId: 'original-session', workspaceRoot: 'F:/original', text: '主栏原行为', model });
    expect(addTabSpy.mock.calls.at(-1)?.[0]).not.toHaveProperty('open');
  });
  it('/team 使用原会话启动既有自动队伍并真正发送，不读取新活动会话', async () => {
    await executeCollaborationCommand('open_team', { sessionId: 'original-session', workspaceRoot: 'F:/original', text: '只读核对当前目录', model });
    expect(bridge.collaborationStart).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'original-session', selection: expect.objectContaining({ mode: 'auto' }) }));
    expect(bridge.send).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'original-session', text: '只读核对当前目录' }));
    expect(bridge.send.mock.calls[0]![0].requestId).not.toBe(bridge.collaborationStart.mock.calls[0]![0].requestId);
    bridge.send.mockRejectedValueOnce(new Error('队伍发送回执丢失'));
    const input = { sessionId: 'original-session', workspaceRoot: 'F:/original', text: '保留这次任务', model };
    await expect(executeCollaborationCommand('open_team', input, { requestId: 'stable-team-request', sendRequestId: 'stable-send-request' })).rejects.toThrow('队伍发送回执丢失');
    const retryId = bridge.send.mock.calls.at(-1)![0].requestId;
    await executeCollaborationCommand('open_team', input, { requestId: 'stable-team-request', sendRequestId: 'stable-send-request' });
    expect(bridge.collaborationStart.mock.calls.at(-1)![0]).toEqual(bridge.collaborationStart.mock.calls.at(-2)![0]);
    expect(bridge.send.mock.calls.at(-1)![0].requestId).toBe(retryId);
    bridge.send.mockImplementationOnce(async (message) => {
      await bridge.send({ sessionId: message.sessionId, text: '内部待办步骤', internal: true, requestId: message.requestId });
      throw new Error('模拟内部步骤先占用组队标识');
    });
    await expect(executeCollaborationCommand('open_team', input)).rejects.toThrow('模拟内部步骤先占用组队标识');
    expect(bridge.send.mock.calls.at(-1)![0].internal).toBe(true);
    expect(bridge.send.mock.calls.at(-2)![0].requestId).not.toBe(bridge.collaborationStart.mock.calls.at(-1)![0].requestId);
  });
  it('/ext 使用原工作区及原会话，配置为空时不发起且给明确提示', async () => {
    bridge.getSettings.mockResolvedValueOnce({ externalCli: { ...DEFAULT_EXTERNAL_CLI_SETTINGS, profiles: [{ id: 'fixture-cli', name: '本地夹具', executable: 'fixture-cli.exe', rolePreset: 'reviewer', extraArgs: [], supportsResume: false, envAllowlist: [], enabled: true }] } });
    await executeCollaborationCommand('open_external_cli', { sessionId: 'original-session', workspaceRoot: 'F:/original', text: '只读检查', model });
    expect(bridge.externalCliDispatch).toHaveBeenCalledWith(expect.objectContaining({ profileId: 'fixture-cli', sessionId: 'original-session', workspaceRoot: 'F:/original', mode: 'read_only', delivery: 'worker' }));
    await expect(executeCollaborationCommand('open_external_cli', { sessionId: 'original-session', workspaceRoot: 'F:/original', text: '缺配置', model })).rejects.toThrow('还没有可用的外援 CLI');
    expect(bridge.externalCliDispatch).toHaveBeenCalledTimes(1);
  });
  it('三类命令缺任务时不触发任何执行', async () => {
    for (const action of ['open_btw', 'open_team', 'open_external_cli'] as const) {
      await expect(executeCollaborationCommand(action, { sessionId: 'original-session', workspaceRoot: 'F:/original', text: '', model })).rejects.toThrow();
    }
    expect(bridge.createSideSession).not.toHaveBeenCalled();
    expect(bridge.collaborationStart).not.toHaveBeenCalled();
    expect(bridge.externalCliDispatch).not.toHaveBeenCalled();
  });
});

describe('同目录窗口提醒', () => {
  const session = (id: string, root: string): Pick<Session, 'id' | 'title' | 'workspaceRoot'> => ({ id, title: id, workspaceRoot: root });
  it('规范化 Windows 分隔符、大小写与根目录尾斜线', () => {
    expect(sessionWorkspaceKey('F:' + String.fromCharCode(92) + 'Same' + String.fromCharCode(92))).toBe('f:/same');
    expect(sessionWorkspaceKey('F:' + String.fromCharCode(92))).toBe('f:');
    expect(sessionWorkspaceKey(' /tmp/root/ ', false)).toBe('/tmp/root');
    expect(sessionWorkspaceKey('')).toBeNull();
  });
  it('分栏同样按规范化目录比较，不另写一份大小写敏感规则', () => {
    const primary = session('main', 'F:/Shared/');
    const secondary = session('split', 'f:' + String.fromCharCode(92) + 'shared');
    expect(sharedSessionWorkspace({ session: primary, detachedSessionIds: [], peerSessions: [] })).toBeNull();
    expect(sessionWorkspaceKey(primary.workspaceRoot)).toBe(sessionWorkspaceKey(secondary.workspaceRoot));
    const worktree = session('worktree', 'F:/Shared-feature');
    expect(sessionWorkspaceKey(worktree.workspaceRoot)).not.toBe(sessionWorkspaceKey(primary.workspaceRoot));
  });
  it('仅对不同会话的同目录拆窗提示，回嵌/关闭后的空映射移除提示', () => {
    const current = session('main', 'F:/Shared/');
    const detached = session('detached', 'f:' + String.fromCharCode(92) + 'shared');
    const other = session('other', 'F:/worktree');
    expect(sharedSessionWorkspace({ session: current, detachedSessionIds: [detached.id], peerSessions: [detached] })).toEqual(detached);
    expect(current.id !== detached.id, 'different session').toBe(true);
    expect(sessionWorkspaceKey(current.workspaceRoot) === sessionWorkspaceKey(detached.workspaceRoot), 'keys').toBe(true);
    expect(sharedSessionWorkspace({ session: detached, detachedSessionIds: [current.id], peerSessions: [current] })).toEqual(current);
    expect(sharedSessionWorkspace({ session: current, detachedSessionIds: [detached.id], peerSessions: [other] })).toBeNull();
    expect(sharedSessionWorkspace({ session: current, detachedSessionIds: [current.id], peerSessions: [current] })).toBeNull();
    expect(sharedSessionWorkspace({ session: current, detachedSessionIds: [], peerSessions: [detached] })).toBeNull();
    expect(sharedSessionWorkspace({ session: current, detachedSessionIds: [detached.id], peerSessions: [{ ...detached, workspaceRoot: 'F:/worktree' }] })).toBeNull();
  });
});