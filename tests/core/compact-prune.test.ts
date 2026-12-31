import assert from 'node:assert/strict';
import { test } from 'vitest';
import type { ProviderPort, ProviderTurnRequest } from '../../src/core/ports.js';
import { SessionService, SESSION_COMPACT_KEY_PREFIX } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { DEFAULT_AUTO_COMPACT, DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import {
  PRUNE_MINIMUM, PRUNED_TOOL_OUTPUT, pruneToolOutputs, readCompactState, readMeasuredContextTokens, readRawCompactState,
} from '../../src/core/session/context-and-compact.js';
import type { SessionRuntimeState } from '../../src/core/session/session-state.js';
import { createIsolatedTestContext } from './test-helpers.js';

function toolEvent(output: unknown, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ phase: 'result', stepIndex: 2, toolName: 'read_file', input: { path: 'src/a.ts' }, isError: false, output, ...extra });
}

test('Tier 1 只替换保护区外的旧 output，保留元数据且达到最小回收量才推进', () => {
  const output = 'x'.repeat(120_000);
  const history = [
    { seq: 1, turnId: 'old-1', role: 'tool', toolName: 'read_file', content: toolEvent(output, { spillId: 'spill-old', errorCode: null }) },
    { seq: 2, turnId: 'old-1', role: 'assistant', content: '早期结论' },
    { seq: 3, turnId: 'recent', role: 'user', content: '尾部保护 ' + 'y'.repeat(180_000) },
  ];
  const first = pruneToolOutputs(history, 'current');
  assert.equal(first.prunedCount, 1);
  assert.ok(first.reclaimedTokens >= PRUNE_MINIMUM);
  assert.equal(first.prunedBeforeSeq, 1);
  const event = JSON.parse(first.history[0]!.content as string);
  assert.deepEqual(event.input, { path: 'src/a.ts' });
  assert.equal(event.isError, false);
  assert.equal(event.errorCode, null);
  assert.equal(event.spillId, 'spill-old');
  assert.equal(event.output, PRUNED_TOOL_OUTPUT);
  assert.equal(history[0]!.content.includes(PRUNED_TOOL_OUTPUT), false, '原始历史不可被修改');

  const replayed = pruneToolOutputs(first.history, 'next-current', first.prunedBeforeSeq);
  assert.equal(replayed.prunedCount, 0, '已剪枝水位必须阻止重复计数');
  assert.equal(JSON.parse(String(replayed.history[0]!.content)).output, PRUNED_TOOL_OUTPUT, '历史副本继续回放占位符');
  const longTailReplay = pruneToolOutputs(first.history, 'next-current', first.prunedBeforeSeq, 80_000);
  assert.equal(JSON.parse(String(longTailReplay.history[0]!.content)).output, PRUNED_TOOL_OUTPUT, '尾部重新变长后仍须回放水位内占位符');

  const crossingTail = [
    { seq: 1, turnId: 'old', role: 'tool', toolName: 'read_file', content: toolEvent(output) },
    { seq: 2, turnId: 'recent', role: 'tool', toolName: 'read_file', content: toolEvent(output) },
    { seq: 3, turnId: 'recent', role: 'assistant', content: 'x'.repeat(100_000) },
  ];
  const crossing = pruneToolOutputs(crossingTail, 'current');
  assert.equal(crossing.prunedCount, 1, '越过 40k 的那条消息仍受保护，只能剪更旧消息');
  assert.equal(crossing.prunedBeforeSeq, 1);
  assert.equal(JSON.parse(String(crossing.history[1]!.content)).output, output);

  const underMinimum = [
    { seq: 1, turnId: 'old', role: 'tool', toolName: 'read_file', content: toolEvent('o'.repeat(50_000)) },
    { seq: 2, turnId: 'recent', role: 'assistant', content: '尾部' },
  ];
  const smallReclaim = pruneToolOutputs(underMinimum, 'current', -1, 39_999);
  assert.equal(smallReclaim.history[0], underMinimum[0], '未达到最小回收量时不得偷偷替换本次历史');
  assert.equal(smallReclaim.prunedCount, 0);
  assert.equal(smallReclaim.reclaimedTokens, 0);
  const smallTail = [
    { seq: 1, turnId: 'old', role: 'tool', toolName: 'read_file', content: toolEvent('short') }
  ];
  assert.equal(pruneToolOutputs(smallTail, 'current').prunedCount, 0);
  const protectedTail = [
    { seq: 1, turnId: 'old', role: 'tool', toolName: 'read_file', content: toolEvent(output) },
    { seq: 2, turnId: 'recent', role: 'assistant', content: 'z'.repeat(80_000) },
  ];
  assert.equal(pruneToolOutputs(protectedTail, 'current').prunedCount, 0, '尾部 40k tokens 内不得剪枝');
});

test('Tier 1 硬豁免当前轮、技能、应用检查与待办工具，损坏 JSON 不剪', () => {
  const output = 'x'.repeat(120_000);
  const history = ['activate_skill', 'inspect_app', 'todo_read', 'todo_write', 'read_file'].map((toolName, index) => ({
    seq: index + 1,
    turnId: toolName === 'read_file' ? 'current' : 'old',
    role: 'tool',
    toolName,
    content: toolEvent(output, { toolName }),
  }));
  history.push({ seq: 6, turnId: 'old', role: 'tool', toolName: 'read_file', content: '{bad json' });
  const result = pruneToolOutputs(history, 'current');
  assert.equal(result.prunedCount, 0);
  assert.equal(result.prunedBeforeSeq, -1);
});

test('剪枝水位写入同一 compact 键但不注入空摘要，过期 measuredTokens 被折扣', async () => {
  const ctx = createIsolatedTestContext('jsll-prune-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const requests: ProviderTurnRequest[] = [];
  const provider: ProviderPort = {
    name: 'prune-provider',
    async *streamTurn(request) {
      requests.push(request);
      yield { type: 'text-delta', delta: '继续' };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  const service = new SessionService({
    storage,
    providerPort: provider,
    readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, autoCompact: { ...DEFAULT_AUTO_COMPACT, thresholdRatio: 0.8 } }),
  });
  try {
    storage.saveProviderConfig({ id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', defaultModelId: 'large',
      modelOptions: { large: { smart: false, overrides: { contextWindow: 500_000 } } } });
    const session = service.createSession({ workspaceRoot: ctx.workspaceDir });
    for (let index = 0; index < 10; index += 1) {
      const turn = storage.createTurn({ id: `prune-turn-${index}`, sessionId: session.id, providerId: 'p', modelId: 'large' });
      storage.upsertMessage({ id: `prune-user-${index}`, sessionId: session.id, turnId: turn.id, role: 'user', status: 'completed', content: `请求 ${index} ` + 'u'.repeat(10_000) });
      storage.upsertMessage({ id: `prune-tool-${index}`, sessionId: session.id, turnId: turn.id, role: 'tool', toolName: 'read_file', status: 'completed',
        content: toolEvent({ spillId: `spill-${index}`, content: 'o'.repeat(80_000) }, { toolName: 'read_file', input: { path: `f-${index}.ts` } }) });
      storage.upsertMessage({ id: `prune-assistant-${index}`, sessionId: session.id, turnId: turn.id, role: 'assistant', status: 'completed', content: '完成' });
      storage.updateTurn(turn.id, { status: 'completed' });
    }
    storage.upsertUsageRecord({ id: 'usage-old', callId: 'call-old', sessionId: session.id, turnId: 'prune-turn-9', role: 'main', providerId: 'p', modelId: 'large', status: 'completed',
      inputTokens: 490_000, uncachedInputTokens: 490_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 490_000, cacheInclusion: null,
      outputDurationMs: null, totalDurationMs: null, contextInputTokens: 490_000, contextWindowTokens: 500_000, createdAt: new Date().toISOString() });
    await service.send({ sessionId: session.id, providerId: 'p', modelId: 'large', text: '剪枝后继续' });
    const persisted = storage.getAppState(SESSION_COMPACT_KEY_PREFIX + session.id) as { compactedBeforeSeq: number; summary: string; prunedToolCount: number; prunedTokens: number; prunedUsageId: string };
    assert.ok(persisted.prunedToolCount > 0);
    assert.ok(persisted.prunedTokens >= PRUNE_MINIMUM);
    assert.equal(persisted.prunedUsageId, 'usage-old');
    const { state } = service as unknown as { state: SessionRuntimeState };
    assert.equal(readMeasuredContextTokens(state, session.id, { providerId: 'p', modelId: 'large' }, readRawCompactState(storage, session.id)), 0, '剪枝后旧供应商真实用量必须归零');
    assert.equal(readCompactState(storage, session.id), null, '只有剪枝水位时不可注入空摘要');
    assert.equal(requests[0]!.messages.some(message => message.role === 'system' && String(message.content).startsWith('[auto-compact]')), false);
    const prunedMessage = requests[0]!.messages.find(message => message.role === 'tool' && String(message.content).includes(PRUNED_TOOL_OUTPUT));
    assert.ok(prunedMessage, '真实请求必须携带剪枝占位符');
    const event = JSON.parse(String(prunedMessage!.content));
    assert.equal(typeof event.input.path, 'string');
    assert.equal(event.isError, false);
    assert.ok(event.spillId);
    assert.equal(storage.listMessages(session.id).filter(message => message.role === 'tool' && message.content.includes(PRUNED_TOOL_OUTPUT)).length, 0, '原始工具消息保持不变');
    assert.equal(persisted.summary, '');
    await service.send({ sessionId: session.id, providerId: 'p', modelId: 'large', text: '剪枝后第二轮' });
    assert.equal(requests.length, 2);
    assert.ok(requests[1]!.messages.some(message => message.role === 'tool' && String(message.content).includes(PRUNED_TOOL_OUTPUT)), '下一轮必须继续回放剪枝占位符');
    const afterReplay = storage.getAppState(SESSION_COMPACT_KEY_PREFIX + session.id) as { prunedToolCount: number };
    assert.equal(afterReplay.prunedToolCount, persisted.prunedToolCount, '重放不得重复推进水位');
  } finally {
    service.disposeBackgroundCompactions();
    storage.close();
    ctx.cleanup();
  }
});

test('只有一条旧工具历史时也执行 Tier 1，不被全量压缩最小轮数挡住', async () => {
  const ctx = createIsolatedTestContext('jsll-prune-single-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const requests: ProviderTurnRequest[] = [];
  const provider: ProviderPort = { name: 'single-prune', async *streamTurn(request) {
    requests.push(request);
    yield { type: 'text-delta', delta: '继续' };
    yield { type: 'finish', finishReason: 'stop' };
  } };
  const service = new SessionService({ storage, providerPort: provider,
    readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, autoCompact: { ...DEFAULT_AUTO_COMPACT, thresholdRatio: 0.95 } }) });
  try {
    storage.saveProviderConfig({ id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', defaultModelId: 'large',
      modelOptions: { large: { smart: false, overrides: { contextWindow: 500_000 } } } });
    const session = service.createSession({ workspaceRoot: ctx.workspaceDir });
    const turn = storage.createTurn({ id: 'single-old', sessionId: session.id, providerId: 'p', modelId: 'large' });
    storage.upsertMessage({ id: 'single-tool', sessionId: session.id, turnId: turn.id, role: 'tool', toolName: 'read_file', status: 'completed',
      content: toolEvent('o'.repeat(120_000)) });
    storage.updateTurn(turn.id, { status: 'completed' });
    await service.send({ sessionId: session.id, providerId: 'p', modelId: 'large', text: '继续 ' + 'x'.repeat(170_000) });
    assert.ok(requests[0]!.messages.some(message => message.role === 'tool' && String(message.content).includes(PRUNED_TOOL_OUTPUT)), '单条旧工具历史也必须剪枝');
    const persisted = storage.getAppState(SESSION_COMPACT_KEY_PREFIX + session.id) as { compactedBeforeSeq: number; summary: string; prunedToolCount: number };
    assert.equal(persisted.compactedBeforeSeq, -1, 'Tier 1 不得伪装成全量压缩');
    assert.equal(persisted.summary, '');
    assert.equal(persisted.prunedToolCount, 1);
  } finally {
    service.disposeBackgroundCompactions();
    storage.close();
    ctx.cleanup();
  }
});

test('剪枝关闭后真实请求恢复旧 output，形成成对反证', async () => {
  const ctx = createIsolatedTestContext('jsll-no-prune-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const requests: ProviderTurnRequest[] = [];
  const provider: ProviderPort = { name: 'p', async *streamTurn(request) {
    requests.push(request);
    yield { type: 'text-delta', delta: 'ok' };
    yield { type: 'finish', finishReason: 'stop' };
  } };
  const service = new SessionService({ storage, providerPort: provider,
    readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, autoCompact: { ...DEFAULT_AUTO_COMPACT, thresholdRatio: 0.9, prune: false } }) });
  try {
    storage.saveProviderConfig({ id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', defaultModelId: 'm',
      modelOptions: { m: { smart: false, overrides: { contextWindow: 500_000 } } } });
    const session = service.createSession({ workspaceRoot: ctx.workspaceDir });
    const turn = storage.createTurn({ id: 'old-turn', sessionId: session.id, providerId: 'p', modelId: 'm' });
    storage.upsertMessage({ id: 'old-u', sessionId: session.id, turnId: turn.id, role: 'user', status: 'completed', content: 'u'.repeat(50_000) });
    storage.upsertMessage({ id: 'old-t', sessionId: session.id, turnId: turn.id, role: 'tool', toolName: 'read_file', status: 'completed', content: toolEvent('o'.repeat(120_000)) });
    storage.upsertMessage({ id: 'old-a', sessionId: session.id, turnId: turn.id, role: 'assistant', status: 'completed', content: 'z'.repeat(50_000) });
    storage.updateTurn(turn.id, { status: 'completed' });
    await service.send({ sessionId: session.id, providerId: 'p', modelId: 'm', text: '继续' });
    assert.equal(requests[0]!.messages.some(message => String(message.content).includes(PRUNED_TOOL_OUTPUT)), false);
    assert.equal(requests[0]!.messages.some(message => message.role === 'tool' && String(message.content).includes('o'.repeat(1000))), true);
    assert.equal(storage.getAppState(SESSION_COMPACT_KEY_PREFIX + session.id), undefined);
  } finally {
    service.disposeBackgroundCompactions();
    storage.close();
    ctx.cleanup();
  }
});
