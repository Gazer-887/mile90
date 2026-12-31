import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'vitest';
import { ExecutionGate } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

function approvingPort(clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_judge',
        reason: 'test',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

function makeGate(options: {
  judge?: ConstructorParameters<typeof ExecutionGate>[0]['approvalJudge'];
  clock: MutableClock;
  service: SessionService;
}) {
  return new ExecutionGate({
    service: {
      storage: options.service.storage as never,
      requestAndAuditApproval: (input) => options.service.requestAndAuditApproval(input),
    },
    allowAutoEdit: true,
    clock: options.clock,
    approvalJudge: options.judge,
  });
}

function setup(prefix: string, judge?: ConstructorParameters<typeof ExecutionGate>[0]['approvalJudge']) {
  const ctx = createIsolatedTestContext(prefix);
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  const service = new SessionService({
    storage,
    clock,
    processId: 'proc_judge',
    approvalPort: approvingPort(clock),
  });
  const session = service.createSession({
    title: '判官测试',
    workspaceRoot: ctx.workspaceDir,
    permissionMode: 'smart',
  });
  const turn = storage.createTurn({
    id: 'turn_judge',
    sessionId: session.id,
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
  });
  const gate = makeGate({ judge, clock, service });
  return { ctx, storage, service, session, turn, gate, clock };
}

const CONFIG_FILE = 'deploy.config.json';

test('判官可用且判 approve：规则链 escalate 的候选被放行', async () => {
  let judgeCalls = 0;
  const s = setup('jsll-judge-approve-', async () => {
    judgeCalls += 1;
    return { verdict: 'approve', reason: '常规配置文件更新' };
  });
  try {
    const res = await s.gate.authorizeWrite({
      sessionId: s.session.id,
      turnId: s.turn.id,
      callId: 'c1',
      toolName: 'write_file',
      rawPath: path.join(s.ctx.workspaceDir, CONFIG_FILE),
      beforeContentHash: null,
      afterContentHash: 'a'.repeat(64),
      newSizeBytes: 64,
      currentSizeBytes: null,
      summary: '写入配置',
      consequence: '测试',
    });
    assert.equal(judgeCalls, 1, '规则链 escalate 后应调用判官');
    assert.equal(res.autoApproved, true, '判官 approve 应放行');
  } finally {
    s.storage.close();
    s.ctx.cleanup();
  }
});

test('判官判 escalate：仍交给人审批', async () => {
  const s = setup('jsll-judge-escalate-', async () => ({
    verdict: 'escalate',
    reason: '配置变更需人工确认',
  }));
  try {
    const res = await s.gate.authorizeWrite({
      sessionId: s.session.id,
      turnId: s.turn.id,
      callId: 'c2',
      toolName: 'write_file',
      rawPath: path.join(s.ctx.workspaceDir, CONFIG_FILE),
      beforeContentHash: null,
      afterContentHash: 'b'.repeat(64),
      newSizeBytes: 64,
      currentSizeBytes: null,
      summary: '写入配置',
      consequence: '测试',
    });
    assert.equal(res.autoApproved, false, '判官 escalate 不应自动放行');
    assert.ok(res.approvalOutcome, '应产生人工审批记录');
  } finally {
    s.storage.close();
    s.ctx.cleanup();
  }
});

test('判官抛错或超时：回退规则链结论（escalate），不放行', async () => {
  const s = setup('jsll-judge-fail-', async () => {
    throw new Error('judge timeout');
  });
  try {
    const res = await s.gate.authorizeWrite({
      sessionId: s.session.id,
      turnId: s.turn.id,
      callId: 'c3',
      toolName: 'write_file',
      rawPath: path.join(s.ctx.workspaceDir, CONFIG_FILE),
      beforeContentHash: null,
      afterContentHash: 'c'.repeat(64),
      newSizeBytes: 64,
      currentSizeBytes: null,
      summary: '写入配置',
      consequence: '测试',
    });
    assert.equal(res.autoApproved, false, '判官故障必须回退规则链，不得放行');
  } finally {
    s.storage.close();
    s.ctx.cleanup();
  }
});

test('判官不得越过受保护路径硬地板', async () => {
  let judgeCalls = 0;
  const s = setup('jsll-judge-protected-', async () => {
    judgeCalls += 1;
    return { verdict: 'approve', reason: '试图放行受保护路径' };
  });
  try {
    // 受保护路径在规则链最前就 escalate，判官不应被调用（最终交给人审批）
    const res = await s.gate.authorizeWrite({
      sessionId: s.session.id,
      turnId: s.turn.id,
      callId: 'c4',
      toolName: 'write_file',
      rawPath: path.join(s.ctx.workspaceDir, '.env'),
      beforeContentHash: null,
      afterContentHash: 'd'.repeat(64),
      newSizeBytes: 64,
      currentSizeBytes: null,
      summary: '写入 .env',
      consequence: '测试',
    });
    assert.equal(judgeCalls, 0, '受保护路径不得交给判官放行');
    assert.equal(res.autoApproved, false, '受保护路径必须人工确认');
  } finally {
    s.storage.close();
    s.ctx.cleanup();
  }
});
