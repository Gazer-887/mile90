import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { ExecutionGate, disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { TeamService } from '../../src/core/team-service.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

/** 全批准端口：本用例只验「团队地板放不放行」，审批本身由 execution-gate.test.ts 覆盖。 */
function approvingPort(clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(request: ApprovalRequest) {
      return {
        approvalId: request.id,
        sessionId: request.sessionId,
        actionDigest: request.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_team_gate',
        reason: 'test-approve',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

/**
 * 全队只读第二道地板（M4 切片 2，复核 UX-P1-2）。
 *
 * 为什么单独一个用例：第一道地板在 executor 的 schema/分发侧（tools-provider 切片 3 已覆盖），
 * 这里验的是**闸层**那一层——它是写/删/命令的唯一必经路，也是绕过 executor 的调用路径的最后一道。
 * 断言要求「真的没写进磁盘」，只看报错码不算数。
 */
test('ExecutionGate 团队只读地板：写/删/命令三路都拒且磁盘零变化；关掉后放行', async () => {
  const ctx = createIsolatedTestContext('jsll-team-gate-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const rock = path.join(ctx.workspaceDir, 'untouched.txt');
    fs.writeFileSync(rock, 'original\n', 'utf8');
    const originalHash = 'sha256:' + 'a'.repeat(64);

    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_team_gate',
      approvalPort: approvingPort(clock),
    });
    const coordinator = service.createSession({ title: '协调会话', workspaceRoot: ctx.workspaceDir });
    const teamService = new TeamService({ storage, clock });
    const team = teamService.createTeam({
      coordinatorSessionId: coordinator.id,
      title: '只读队',
    });
    const member = await teamService.addMember({
      teamId: team.id,
      name: 'alice',
      brief: '干活',
    });

    const gate = new ExecutionGate({
      service,
      clock,
      teamWriteGuard: (sessionId) => teamService.describeWriteDenial(sessionId),
    });
    const turn = storage.createTurn({
      id: 'turn_team_gate_1',
      sessionId: member.sessionId,
      providerId: 'p1',
      modelId: 'm1',
    });

    // 1) 只读关闭：写放行（walk 到审批阶段；这里只断言不抛团队地板错）。
    await gate.authorizeWrite({
      sessionId: member.sessionId,
      turnId: turn.id,
      callId: 'call_1',
      toolName: 'write_file',
      rawPath: rock,
      beforeContentHash: originalHash,
      afterContentHash: originalHash,
      newSizeBytes: 10,
      summary: '写测试文件',
      consequence: '覆盖 untouched.txt',
    });

    // 2) 开全队只读：三路都必须被拒，且文件内容一个字节都没变。
    teamService.setTeamReadonly(team.id, true);

    await assert.rejects(
      async () =>
        gate.authorizeWrite({
          sessionId: member.sessionId,
          turnId: turn.id,
          callId: 'call_2',
          toolName: 'write_file',
          rawPath: rock,
          beforeContentHash: originalHash,
          afterContentHash: originalHash,
          newSizeBytes: 10,
          summary: '写测试文件',
          consequence: '覆盖 untouched.txt',
        }),
      (err: unknown) => {
        assert.ok(isCoreError(err), '应抛 CoreError');
        assert.equal(err.code, 'APPROVAL_DENIED');
        assert.match(err.message, /全队只读/);
        return true;
      },
    );

    await assert.rejects(
      async () =>
        gate.authorizeDelete({
          sessionId: member.sessionId,
          turnId: turn.id,
          callId: 'call_3',
          rawPath: rock,
          beforeContentHash: originalHash,
          permanent: false,
          summary: '删测试文件',
          consequence: '移入回收站',
        }),
      (err: unknown) => {
        assert.ok(isCoreError(err));
        assert.equal(err.code, 'APPROVAL_DENIED');
        assert.match(err.message, /全队只读/);
        return true;
      },
    );

    await assert.rejects(
      async () =>
        gate.authorizeExec({
          sessionId: member.sessionId,
          turnId: turn.id,
          callId: 'call_4',
          command: 'echo hi',
          cwd: ctx.workspaceDir,
          isCrossWorkspace: false,
          summary: '跑个命令',
          consequence: '标准输出',
        }),
      (err: unknown) => {
        assert.ok(isCoreError(err));
        assert.equal(err.code, 'APPROVAL_DENIED');
        assert.match(err.message, /全队只读/);
        return true;
      },
    );

    assert.equal(fs.readFileSync(rock, 'utf8'), 'original\n', '只读期间磁盘必须零变化');
    assert.ok(fs.existsSync(rock), '只读期间不得删除文件');

    // 3) 非团队成员完全不受影响（普通会话零感知）。
    const normal = service.createSession({ title: '普通会话', workspaceRoot: ctx.workspaceDir });
    const normalTurn = storage.createTurn({
      id: 'turn_normal_1',
      sessionId: normal.id,
      providerId: 'p1',
      modelId: 'm1',
    });
    await gate.authorizeWrite({
      sessionId: normal.id,
      turnId: normalTurn.id,
      callId: 'call_5',
      toolName: 'write_file',
      rawPath: rock,
      beforeContentHash: originalHash,
      afterContentHash: originalHash,
      newSizeBytes: 10,
      summary: '普通会话写',
      consequence: '覆盖',
    });

    // 4) 关掉只读：同一条路径立刻放行（开关是即时的，不是重启才生效）。
    teamService.setTeamReadonly(team.id, false);
    await gate.authorizeWrite({
      sessionId: member.sessionId,
      turnId: turn.id,
      callId: 'call_6',
      toolName: 'write_file',
      rawPath: rock,
      beforeContentHash: originalHash,
      afterContentHash: originalHash,
      newSizeBytes: 10,
      summary: '写测试文件',
      consequence: '覆盖 untouched.txt',
    });
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});
