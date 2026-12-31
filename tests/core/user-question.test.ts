import assert from 'node:assert/strict';
import { test } from 'vitest';
import { runAskUserQuestionTool } from '../../src/core/tools/question-tools.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

function noopApproval(clock: MutableClock): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_q',
        reason: 'test',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

function makeService(): {
  service: SessionService;
  storage: SqliteStorage;
  sessionId: string;
  turnId: string;
  cleanup: () => void;
} {
  const ctx = createIsolatedTestContext('jsll-question-');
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
    processId: 'proc_question',
    approvalPort: noopApproval(clock),
  });
  const session = service.createSession({
    title: '问答',
    workspaceRoot: ctx.workspaceDir,
    permissionMode: 'ask',
  });
  const turn = storage.createTurn({
    id: 'turn_q',
    sessionId: session.id,
    providerId: 'p',
    modelId: 'm',
  });
  return {
    service,
    storage,
    sessionId: session.id,
    turnId: turn.id,
    cleanup: () => {
      storage.close();
      ctx.cleanup();
    },
  };
}

const questions = [
  {
    question: '选哪个方案？',
    header: '方案',
    options: [{ label: '方案 A' }, { label: '方案 B' }],
  },
];

test('问答卡片：点选后答案回传，事件成对且不进审批审计', async () => {
  const h = makeService();
  try {
    const events: string[] = [];
    h.service.subscribe(h.sessionId, (event) => {
      if (event.type === 'question.requested' || event.type === 'question.resolved') {
        events.push(event.type);
      }
    });

    const pending = h.service.askUserQuestions({
      sessionId: h.sessionId,
      turnId: h.turnId,
      callId: 'call_q1',
      questions,
    });

    // 等到待问列表出现
    for (let i = 0; i < 50 && h.service.listPendingQuestions(h.sessionId).length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const listed = h.service.listPendingQuestions(h.sessionId);
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.questions[0]!.options.length, 2);

    h.service.submitUserQuestion({
      sessionId: h.sessionId,
      requestId: listed[0]!.id,
      answers: { '选哪个方案？': '方案 A' },
    });

    const result = await pending;
    assert.equal(result.cancelled, false);
    assert.equal(result.answers['选哪个方案？'], '方案 A');
    assert.deepEqual(events, ['question.requested', 'question.resolved']);
    assert.equal(h.service.listPendingQuestions(h.sessionId).length, 0, '提交后必须从待问列表移除');
    // 问答不写审批审计。
    assert.equal(h.storage.listApprovalAudits(h.sessionId).length, 0);
  } finally {
    h.cleanup();
  }
});

test('问答卡片：跳过返回 cancelled，不编造答案', async () => {
  const h = makeService();
  try {
    const pending = h.service.askUserQuestions({
      sessionId: h.sessionId,
      turnId: h.turnId,
      callId: 'call_q2',
      questions,
    });
    for (let i = 0; i < 50 && h.service.listPendingQuestions(h.sessionId).length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const listed = h.service.listPendingQuestions(h.sessionId);
    h.service.submitUserQuestion({
      sessionId: h.sessionId,
      requestId: listed[0]!.id,
      answers: {},
      cancelled: true,
    });
    const result = await pending;
    assert.equal(result.cancelled, true);
    assert.deepEqual(result.answers, {});
  } finally {
    h.cleanup();
  }
});

test('问答卡片：跨会话提交被拒绝', async () => {
  const h = makeService();
  try {
    const pending = h.service.askUserQuestions({
      sessionId: h.sessionId,
      turnId: h.turnId,
      callId: 'call_q3',
      questions,
    });
    for (let i = 0; i < 50 && h.service.listPendingQuestions(h.sessionId).length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    const listed = h.service.listPendingQuestions(h.sessionId);
    assert.throws(() =>
      h.service.submitUserQuestion({
        sessionId: 'sess_other',
        requestId: listed[0]!.id,
        answers: { '选哪个方案？': '方案 A' },
      }),
    );
    // 原会话仍可正常提交（跨会话拒绝不应把请求作废）。
    h.service.submitUserQuestion({
      sessionId: h.sessionId,
      requestId: listed[0]!.id,
      answers: { '选哪个方案？': '方案 B' },
    });
    const result = await pending;
    assert.equal(result.answers['选哪个方案？'], '方案 B');
  } finally {
    h.cleanup();
  }
});
test('宿主确认卡只接受列出的选项，遭到非法提交后仍可点选', async () => {
  const h = makeService();
  try {
    const question = { ...questions[0]!, choiceOnly: true };
    const pending = h.service.askUserQuestions({
      sessionId: h.sessionId, turnId: h.turnId, callId: 'call_choices', questions: [question],
    });
    const [request] = h.service.listPendingQuestions(h.sessionId);
    assert.equal(request!.questions[0]?.choiceOnly, true);
    const input = { sessionId: h.sessionId, requestId: request!.id };
    assert.throws(() => h.service.submitUserQuestion({ ...input, answers: { [question.question]: '自由填写' } }), /确认卡的选项/);
    h.service.submitUserQuestion({ ...input, answers: { [question.question]: '方案 B' } });
    assert.deepEqual(await pending, { answers: { [question.question]: '方案 B' }, cancelled: false });
  } finally {
    h.cleanup();
  }
});

test('工具问答中止将 Abort 交给轮次，不返回跳过作答', async () => {
  const f = makeService();
  const controller = new AbortController();
  try {
    const pending = runAskUserQuestionTool({ service: { askUserQuestions: (input) => f.service.askUserQuestions(input) } },
      { questions: [{ question: '继续执行？', options: [{ label: '继续' }, { label: '停止' }] }] },
      { sessionId: f.sessionId, turnId: f.turnId, callId: 'q-abort', signal: controller.signal });
    assert.equal(f.service.listPendingQuestions(f.sessionId).length, 1);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(f.service.listPendingQuestions(f.sessionId).length, 0);
  } finally { f.cleanup(); }
});
