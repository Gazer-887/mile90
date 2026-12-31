import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import crypto from 'node:crypto';
import type { ApprovalPort } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function createApprovingPort(seen: ApprovalRequest[], clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      seen.push(req);
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_test',
        reason: 'test-auto-approve',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

function createDenyingPort(clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'denied' as const,
        decidedByProcessId: 'proc_test',
        reason: 'test-deny',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

interface Harness {
  ctx: ReturnType<typeof createIsolatedTestContext>;
  storage: SqliteStorage;
  executor: ReturnType<typeof createToolExecutor>;
  sessionId: string;
  turnId: string;
  approvals: ApprovalRequest[];
  trashed: string[];
}

function makeHarness(
  prefix: string,
  options: { deny?: boolean; trashPath?: (abs: string) => Promise<void> } = {},
): Harness {
  const ctx = createIsolatedTestContext(prefix);
  const clock = new MutableClock();
  const approvals: ApprovalRequest[] = [];
  const trashed: string[] = [];
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
  const service = new SessionService({
    storage,
    clock,
    processId: 'proc_debts',
    approvalPort: options.deny
      ? createDenyingPort(clock)
      : createApprovingPort(approvals, clock),
  });
  const session = service.createSession({
    title: '工具欠账测试',
    workspaceRoot: ctx.workspaceDir,
    permissionMode: 'ask',
  });
  const turn = storage.createTurn({
    id: `turn_${crypto.randomUUID().slice(0, 6)}`,
    sessionId: session.id,
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
  });
  const executor = createToolExecutor({
    service,
    policy,
    clock,
    trashPath:
      options.trashPath ?? (async (abs: string) => void trashed.push(abs)),
  });
  return { ctx, storage, executor, sessionId: session.id, turnId: turn.id, approvals, trashed };
}

function cleanup(h: Harness): void {
  h.storage.close();
  h.ctx.cleanup();
}

test('E-02 read_file：越界读取返回 eof=true 与 nextOffsetLine=null', async () => {
  const h = makeHarness('jsll-e02-');
  try {
    fs.writeFileSync(path.join(h.ctx.workspaceDir, 'a.txt'), 'l1\nl2\nl3\n', 'utf8');
    const first = (await h.executor.executeTool(
      'read_file',
      { path: 'a.txt', offsetLine: 1, limitLines: 2 },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c1' },
    )) as Record<string, unknown>;
    assert.equal(first.ok, true);
    assert.equal(first.eof, false);
    assert.equal(first.nextOffsetLine, 3);

    const beyond = (await h.executor.executeTool(
      'read_file',
      { path: 'a.txt', offsetLine: 99 },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c2' },
    )) as Record<string, unknown>;
    assert.equal(beyond.ok, true);
    assert.equal(beyond.content, '');
    assert.equal(beyond.eof, true);
    assert.equal(beyond.nextOffsetLine, null);
  } finally {
    cleanup(h);
  }
});

test('E-03 edit_file：occurrence 精确定位第 N 处', async () => {
  const h = makeHarness('jsll-e03-');
  try {
    fs.writeFileSync(path.join(h.ctx.workspaceDir, 'b.txt'), 'x\nx\nx\n', 'utf8');
    const res = (await h.executor.executeTool(
      'edit_file',
      { path: 'b.txt', oldText: 'x', newText: 'y', occurrence: 2 },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c3' },
    )) as Record<string, unknown>;
    assert.equal(res.ok, true);
    assert.equal(fs.readFileSync(path.join(h.ctx.workspaceDir, 'b.txt'), 'utf8'), 'x\ny\nx\n');

    // occurrence 越界：整批不写盘
    const over = (await h.executor.executeTool(
      'edit_file',
      { path: 'b.txt', oldText: 'x', newText: 'z', occurrence: 9 },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c4' },
    )) as Record<string, unknown>;
    assert.equal(over.ok, false);
    assert.equal(fs.readFileSync(path.join(h.ctx.workspaceDir, 'b.txt'), 'utf8'), 'x\ny\nx\n');
  } finally {
    cleanup(h);
  }
});

test('E-04 edit_file：expectedHash 失配直接拒绝（并发保护）', async () => {
  const h = makeHarness('jsll-e04-');
  try {
    fs.writeFileSync(path.join(h.ctx.workspaceDir, 'c.txt'), 'hello\n', 'utf8');
    const wrong = 'a'.repeat(64);
    await assert.rejects(
      () =>
        h.executor.executeTool(
          'edit_file',
          { path: 'c.txt', oldText: 'hello', newText: 'hi', expectedHash: wrong },
          { sessionId: h.sessionId, turnId: h.turnId, callId: 'c5' },
        ),
      (err: unknown) => (err as { code?: string }).code === 'APPROVAL_MISMATCH',
    );
    assert.equal(fs.readFileSync(path.join(h.ctx.workspaceDir, 'c.txt'), 'utf8'), 'hello\n');

    // 正确的哈希可放行
    const good = crypto.createHash('sha256').update('hello\n').digest('hex');
    const ok = (await h.executor.executeTool(
      'edit_file',
      { path: 'c.txt', oldText: 'hello', newText: 'hi', expectedHash: good },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c6' },
    )) as Record<string, unknown>;
    assert.equal(ok.ok, true);
    assert.equal(fs.readFileSync(path.join(h.ctx.workspaceDir, 'c.txt'), 'utf8'), 'hi\n');
  } finally {
    cleanup(h);
  }
});

test('G-08 edit_file：patches 原子多段，任一段不命中即整批不写', async () => {
  const h = makeHarness('jsll-g08-');
  try {
    fs.writeFileSync(path.join(h.ctx.workspaceDir, 'd.txt'), 'alpha\nbeta\n', 'utf8');
    const ok = (await h.executor.executeTool(
      'edit_file',
      {
        path: 'd.txt',
        patches: [
          { oldText: 'alpha', newText: 'ALPHA' },
          { oldText: 'beta', newText: 'BETA' },
        ],
      },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c7' },
    )) as Record<string, unknown>;
    assert.equal(ok.ok, true);
    assert.equal(ok.replacements, 2);
    assert.equal(fs.readFileSync(path.join(h.ctx.workspaceDir, 'd.txt'), 'utf8'), 'ALPHA\nBETA\n');

    const bad = (await h.executor.executeTool(
      'edit_file',
      {
        path: 'd.txt',
        patches: [
          { oldText: 'ALPHA', newText: 'A' },
          { oldText: 'not-exist', newText: 'x' },
        ],
      },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c8' },
    )) as Record<string, unknown>;
    assert.equal(bad.ok, false);
    assert.equal(fs.readFileSync(path.join(h.ctx.workspaceDir, 'd.txt'), 'utf8'), 'ALPHA\nBETA\n');
  } finally {
    cleanup(h);
  }
});

test('G-07 write_file：mode=append 追加到末尾且 diff 基于新全文', async () => {
  const h = makeHarness('jsll-g07-');
  try {
    fs.writeFileSync(path.join(h.ctx.workspaceDir, 'e.txt'), 'first\n', 'utf8');
    const res = (await h.executor.executeTool(
      'write_file',
      { path: 'e.txt', content: 'second\n', mode: 'append' },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c9' },
    )) as Record<string, unknown>;
    assert.equal(res.ok, true);
    assert.equal(fs.readFileSync(path.join(h.ctx.workspaceDir, 'e.txt'), 'utf8'), 'first\nsecond\n');

    // 不存在的文件 append 等同创建
    const create = (await h.executor.executeTool(
      'write_file',
      { path: 'f.txt', content: 'new\n', mode: 'append' },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c10' },
    )) as Record<string, unknown>;
    assert.equal(create.ok, true);
    assert.equal(fs.readFileSync(path.join(h.ctx.workspaceDir, 'f.txt'), 'utf8'), 'new\n');
  } finally {
    cleanup(h);
  }
});

test('G-02 delete_file：默认进系统回收站，permanent 才真删，拒绝则不删', async () => {
  const h = makeHarness('jsll-g02-');
  try {
    fs.writeFileSync(path.join(h.ctx.workspaceDir, 'g.txt'), 'bye\n', 'utf8');
    const trashed = (await h.executor.executeTool(
      'delete_file',
      { path: 'g.txt' },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c11' },
    )) as Record<string, unknown>;
    assert.equal(trashed.ok, true);
    assert.equal(trashed.permanent, false);
    assert.equal(h.trashed.length, 1, '应调用系统回收站');
    assert.equal(fs.existsSync(path.join(h.ctx.workspaceDir, 'g.txt')), true, 'stub 未真删');

    fs.writeFileSync(path.join(h.ctx.workspaceDir, 'h.txt'), 'gone\n', 'utf8');
    const perm = (await h.executor.executeTool(
      'delete_file',
      { path: 'h.txt', permanent: true },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c12' },
    )) as Record<string, unknown>;
    assert.equal(perm.ok, true);
    assert.equal(perm.permanent, true);
    assert.equal(fs.existsSync(path.join(h.ctx.workspaceDir, 'h.txt')), false, '永久删除应移除文件');
  } finally {
    cleanup(h);
  }
});

test('B2 run_command：审批通过后真实执行并回传退出码与输出', async () => {
  const h = makeHarness('jsll-run-');
  try {
    const res = (await h.executor.executeTool(
      'run_command',
      { command: 'echo', args: ['hello-exec'], timeoutMs: 15_000 },
      { sessionId: h.sessionId, turnId: h.turnId, callId: 'c14' },
    )) as Record<string, unknown>;
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(String(res.stdout).includes('hello-exec'), true);
    assert.equal(res.timedOut, false);
    // 审批动作应带命令与 exec 类型
    const execReq = h.approvals.find((r) => r.action.toolName === 'run_command');
    assert.ok(execReq, '应产生 run_command 审批请求');
    assert.equal(execReq?.action.actionType, 'exec');
  } finally {
    cleanup(h);
  }
});

test('G-02 delete_file：用户拒绝时文件保持不动', async () => {
  const h = makeHarness('jsll-g02-deny-', { deny: true });
  try {
    fs.writeFileSync(path.join(h.ctx.workspaceDir, 'keep.txt'), 'keep\n', 'utf8');
    await assert.rejects(
      () =>
        h.executor.executeTool(
          'delete_file',
          { path: 'keep.txt' },
          { sessionId: h.sessionId, turnId: h.turnId, callId: 'c13' },
        ),
      (err: unknown) => (err as { code?: string }).code === 'APPROVAL_DENIED',
    );
    assert.equal(fs.existsSync(path.join(h.ctx.workspaceDir, 'keep.txt')), true);
    assert.equal(h.trashed.length, 0);
  } finally {
    cleanup(h);
  }
});

test('T-4 edit_file：全 0 / 全 f 占位哈希按「未提供」处理并回警告', async () => {
  const h = makeHarness('jsll-t4-');
  try {
    fs.writeFileSync(path.join(h.ctx.workspaceDir, 'g.txt'), 'hello\n', 'utf8');
    for (const placeholder of ['0'.repeat(64), 'f'.repeat(64)]) {
      // 每轮先恢复原文：上一轮已把 hello 改成 hi。
      fs.writeFileSync(path.join(h.ctx.workspaceDir, 'g.txt'), 'hello\n', 'utf8');
      const res = (await h.executor.executeTool(
        'edit_file',
        { path: 'g.txt', oldText: 'hello', newText: 'hi', expectedHash: placeholder },
        { sessionId: h.sessionId, turnId: h.turnId, callId: `c_${placeholder[0]}` },
      )) as Record<string, unknown>;
      assert.equal(res.ok, true, '占位哈希不应阻断合法编辑');
      const warnings = res.warnings as string[] | undefined;
      assert.ok(Array.isArray(warnings) && warnings.length > 0, '必须回一条占位哈希警告');
      assert.match(warnings![0]!, /占位值/);
    }
    assert.equal(fs.readFileSync(path.join(h.ctx.workspaceDir, 'g.txt'), 'utf8'), 'hi\n');
  } finally {
    cleanup(h);
  }
});
