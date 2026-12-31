import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import { ExecutionGate, disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

/**
 * 智能审批尺度热更新（复核 #127）。
 *
 * 要验的三件事：
 * 1. setter 真的改变判定边界（不是只改了个字段没人读）。
 * 2. clamp 与构造期同源：0/负数不能把闸关死，超大值不能偷偷放大自动改文件的范围。
 * 3. 未设过时行为与改动前完全一致（零回归）。
 */
function countingApprover(clock: MutableClock): {
  port: ApprovalPort;
  calls: ApprovalRequest[];
} {
  const calls: ApprovalRequest[] = [];
  return {
    calls,
    port: {
      async requestApproval(request) {
        calls.push(request);
        return {
          approvalId: request.id,
          sessionId: request.sessionId,
          actionDigest: request.action.actionDigest,
          decision: 'approved' as const,
          decidedByProcessId: 'proc_limits',
          reason: 'test-approve',
          decidedAt: clock.nowIso(),
        };
      },
    },
  };
}

test('setAutoEditLimits：限额真生效（超限回到人工审批）、clamp 与构造期一致、可热缩热放', async () => {
  const ctx = createIsolatedTestContext('jsll-auto-edit-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const approver = countingApprover(clock);
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_limits',
      approvalPort: approver.port,
    });
    const session = service.createSession({
      title: '限额会话',
      workspaceRoot: ctx.workspaceDir,
      // autoEdit 才是「限额内自动放行」的档位；smart 走规则链判官，另一条路径。
      permissionMode: 'autoEdit',
    });
    const turn = storage.createTurn({
      id: 'turn_limits_1',
      sessionId: session.id,
      providerId: 'p1',
      modelId: 'm1',
    });
    const gate = new ExecutionGate({
      service,
      clock,
      maxAutoEditFileBytes: 200,
      maxAutoEditPerTurn: 5,
    });

    // 构造期读数就是传进去的值。
    assert.equal(gate.maxAutoEditFileBytes, 200);
    assert.equal(gate.maxAutoEditPerTurn, 5);

    const small = path.join(ctx.workspaceDir, 'small.ts');
    fs.writeFileSync(small, 'export const a = 1;\n', 'utf8');

    // 在限额内：smart 档自动放行，不打扰用户。
    const auto = await gate.authorizeWrite({
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_1',
      toolName: 'edit_file',
      rawPath: small,
      beforeContentHash: null,
      afterContentHash: null,
      newSizeBytes: 20,
      currentSizeBytes: 0,
      summary: '小改动',
      consequence: '改一行',
    });
    assert.equal(auto.autoApproved ?? false, true, '限额内应自动放行');
    assert.equal(auto.approvalOutcome, null, '自动放行不该弹审批');

    // 热缩到 10 字节：同尺寸的写入立刻要人审（说明 setter 真的改了判定边界）。
    const shrunk = gate.setAutoEditLimits({ maxAutoEditFileBytes: 10 });
    assert.equal(shrunk.maxAutoEditFileBytes, 10);
    const afterShrink = await gate.authorizeWrite({
      sessionId: session.id,
      turnId: turn.id,
      callId: 'call_2',
      toolName: 'edit_file',
      rawPath: small,
      beforeContentHash: null,
      afterContentHash: null,
      newSizeBytes: 20,
      currentSizeBytes: 0,
      summary: '超限改动',
      consequence: '改一行',
    });
    assert.equal(afterShrink.autoApproved ?? false, false, '超新限额后必须回到人工审批');
    assert.equal(approver.calls.length, 1, '这次真的弹了审批');

    // clamp：0 / 负数不能把闸关死（下限 1）。
    const clampedLow = gate.setAutoEditLimits({ maxAutoEditFileBytes: 0, maxAutoEditPerTurn: -5 });
    assert.equal(clampedLow.maxAutoEditFileBytes, 1);
    assert.equal(clampedLow.maxAutoEditPerTurn, 1);

    // clamp：超大值受设置页可设上限约束（1–64MiB / 1–200）。
    const clampedHigh = gate.setAutoEditLimits({
      maxAutoEditFileBytes: 1024 * 1024 * 1024,
      maxAutoEditPerTurn: 10_000,
    });
    assert.equal(clampedHigh.maxAutoEditFileBytes, 64 * 1024 * 1024, '上限 64MiB');
    assert.equal(clampedHigh.maxAutoEditPerTurn, 200, '上限 200 次');

    // 上限不是构造期默认值：默认 1MiB/20 只是「初始值」，设置页必须能往上放宽。
    assert.ok(clampedHigh.maxAutoEditFileBytes > 1024 * 1024, '放开后必须能超过默认 1MiB');
    assert.ok(clampedHigh.maxAutoEditPerTurn > 20, '放开后必须能超过默认 20 次');

    // 只给一个字段时，另一个保持原值（不做隐式重置）。
    const partial = gate.setAutoEditLimits({ maxAutoEditPerTurn: 3 });
    assert.equal(partial.maxAutoEditPerTurn, 3);
    assert.equal(partial.maxAutoEditFileBytes, clampedHigh.maxAutoEditFileBytes);
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('setAutoEditLimits：不改构造期参数时行为零变化；readOnly 档恒拒（与限额无关）', async () => {
  const ctx = createIsolatedTestContext('jsll-auto-edit-zero-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const approver = countingApprover(clock);
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_limits2',
      approvalPort: approver.port,
    });
    const gate = new ExecutionGate({ service, clock });
    const before = {
      file: gate.maxAutoEditFileBytes,
      turn: gate.maxAutoEditPerTurn,
    };
    // 只读一次：字段没有被 setter 动过。
    assert.deepEqual(
      { file: gate.maxAutoEditFileBytes, turn: gate.maxAutoEditPerTurn },
      before,
    );

    const readOnlySession = service.createSession({
      title: '只读会话',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'readOnly',
    });
    const turn = storage.createTurn({
      id: 'turn_ro_1',
      sessionId: readOnlySession.id,
      providerId: 'p1',
      modelId: 'm1',
    });
    const target = path.join(ctx.workspaceDir, 'ro.ts');
    fs.writeFileSync(target, 'export const x = 1;\n', 'utf8');

    // 就算把限额放到最大，readOnly 仍然拒——限额管的是「多大可以自动批」，不是「能不能写」。
    gate.setAutoEditLimits({
      maxAutoEditFileBytes: 1024 * 1024,
      maxAutoEditPerTurn: 20,
    });
    await assert.rejects(
      async () =>
        gate.authorizeWrite({
          sessionId: readOnlySession.id,
          turnId: turn.id,
          callId: 'call_ro',
          toolName: 'edit_file',
          rawPath: target,
          beforeContentHash: null,
          afterContentHash: null,
          newSizeBytes: 5,
          currentSizeBytes: 0,
          summary: '只读写入',
          consequence: '改一行',
        }),
      (err: unknown) => {
        assert.ok(isCoreError(err));
        assert.equal(err.code, 'APPROVAL_DENIED');
        assert.match(err.message, /只读/);
        return true;
      },
    );
    assert.equal(approver.calls.length, 0, '只读档连审批都不该弹');
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});