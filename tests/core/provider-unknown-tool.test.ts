import assert from 'node:assert/strict';
import { test } from 'vitest';
import { isFatalToolErrorCode, executeBoundedToolCall } from '../../src/core/provider/tools.js';
import { CoreError } from '../../src/core/errors.js';
import type { ToolLoopExecutionState } from '../../src/core/provider/tools.js';
import type { ToolSchemaDefinition } from '../../src/core/tools/schemas.js';

/**
 * P1 dsh-ui（#347 / e2e #343·#346·#349）：未知工具名必须**非致命**。
 *
 * 真机事实：模型会把 GenUI 围栏名 `dsh-ui` 当工具调用（提示词反复教它出 dsh-ui 围栏，
 * 这个混淆可预期）。原先这里设 fatalToolError + abort → **整轮 failed**，前面做完的
 * 工作全部作废——任何成员都会踩。
 *
 * 成对断言（缺一条就能被「把所有错误都降级」的错实现骗过）：
 * ① 未知工具名 → 不设 fatalToolError、不 abort、返回结构化错误 + 可行动指引；
 * ② 反对易：**真致命码仍致命**（APPROVAL_DENIED 预置态仍 throw）。
 */

function makeState(): ToolLoopExecutionState {
  return {
    currentStepIndex: 0,
    fatalToolError: null,
    recordedToolCallIds: new Set<string>(),
    toolAbortController: new AbortController(),
  };
}

function makeOptions(state: ToolLoopExecutionState, definitions: readonly ToolSchemaDefinition[]) {
  return {
    // 执行器在未知工具分支不该被调用——故意让它抛，若被调用则用例会以「不该发生」爆出来。
    executor: () => {
      throw new Error('未知工具分支不该调用执行器');
    },
    definitions,
    sessionId: 'sess_dshui',
    turnId: 'turn_dshui',
    turnCallId: 'call_dshui_turn',
    workspaceRoot: process.cwd(),
    turnSignal: new AbortController().signal,
    state,
    maxOutputChars: 4096,
    knownSecrets: [] as const,
  };
}

test('dsh-ui（P1）：未知/未开放工具名非致命——不 abort、给可行动指引、后续还能继续跑', async () => {
  const state = makeState();
  // 空的 definitions：模拟「本会话根本没暴露这个工具」（dsh-ui 就是这种形态）。
  const res = await executeBoundedToolCall({
    toolCallId: 'call_dshui_unknown',
    toolName: 'dsh-ui',
    rawInput: { type: 'team_board' },
    options: makeOptions(state, []),
  });

  // ① 不致命：不设 fatal、不 abort —— 轮次能继续。
  assert.equal(state.fatalToolError, null, '未知工具名不得设成致命错误（否则整轮作废）');
  assert.equal(
    state.toolAbortController.signal.aborted,
    false,
    '未知工具名不得 abort 轮次（真机 dsh-ui 误用会让整轮 failed）',
  );

  // ② 返回结构化错误而不是抛：模型据此自我纠正。
  assert.equal(res.isError, true);
  assert.equal(res.errorCode, 'UNSUPPORTED');
  const message = (res.output as { message?: string }).message ?? '';
  assert.match(message, /没有名为\s*dsh-ui\s*的工具/, '必须明确说「没有这个工具」');
  assert.match(message, /dsh-ui 围栏/, '必须给出围栏这条正确用法（这是模型真正的意图）');
  assert.match(message, /write_file|read_file|run_command/, '必须指向已有工具，否则模型无处可去');

  // ③ 已登记 toolCallId（避免同一次调用被重复记账/重复上报）。
  assert.ok(state.recordedToolCallIds.has('call_dshui_unknown'));

  // ④ 后续工具调用仍可执行：致命态为空时不会在入口 throw。
  await assert.doesNotReject(async () => {
    await executeBoundedToolCall({
      toolCallId: 'call_after_dshui',
      toolName: 'dsh-ui',
      rawInput: {},
      options: makeOptions(state, []),
    });
  });
});

test('dsh-ui（P1）反对易：真致命码仍致命，没被一刀切削掉', async () => {
  // 预置真致命态（审批拒绝是安全语义，不是模型笔误，必须继续终止整轮）。
  const fatal = new CoreError('APPROVAL_DENIED', '用户拒绝了这次操作', { recoverable: false });
  const state = makeState();
  state.fatalToolError = fatal;

  await assert.rejects(
    async () =>
      executeBoundedToolCall({
        toolCallId: 'call_fatal',
        toolName: 'write_file',
        rawInput: {},
        options: makeOptions(state, []),
      }),
    (err: unknown) => err === fatal,
    '预置致命态必须原样抛出——若被降级，说明改动削掉了安全语义',
  );
  // 致命码集合本身未被改动（防止有人顺手把 APPROVAL_DENIED 从集合里删掉）。
  assert.equal(isFatalToolErrorCode('APPROVAL_DENIED'), true);
  assert.equal(isFatalToolErrorCode('APPROVAL_MISMATCH'), true);
  assert.equal(isFatalToolErrorCode('ABORTED'), true);
  assert.equal(isFatalToolErrorCode('UNSUPPORTED'), false, 'UNSUPPORTED 必须留在非致命侧');
});
