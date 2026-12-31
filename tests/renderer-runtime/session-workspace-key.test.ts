import { describe, expect, it } from 'vitest';
import { sessionWorkspaceKey, sharedSessionWorkspace } from '../../src/renderer/src/services/session-concurrency';
describe('目录匹配纯函数', () => {
  it('Windows 路径按大小写、分隔符和尾斜线归一', () => {
    const main = { id: 'main', title: 'main', workspaceRoot: 'F:/Shared/' };
    const detached = { id: 'detached', title: 'detached', workspaceRoot: 'f:' + String.fromCharCode(92) + 'shared' };
    expect(sessionWorkspaceKey(main.workspaceRoot)).toBe('f:/shared');
    expect(sessionWorkspaceKey(detached.workspaceRoot)).toBe('f:/shared');
    expect(sharedSessionWorkspace({ session: detached, detachedSessionIds: ['main'], peerSessions: [main] })).toEqual(main);
  });
});