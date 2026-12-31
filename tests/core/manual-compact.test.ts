import assert from 'node:assert/strict';
import { expect, test, vi } from 'vitest';
import type { CompleteOnceRequest, CompleteOnceResult, ProviderPort } from '../../src/core/ports.js';
import { SessionService, SESSION_COMPACT_KEY_PREFIX } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings } from '../../src/shared/desktop.js';
import { createIsolatedTestContext } from './test-helpers.js';
import type { SessionRuntimeState } from '../../src/core/session/session-state.js';

const anchored = [
  '### 目标约束',
  '保留登录与刷新流程',
  '### 已验证事实',
  '注册接口已通过测试',
  '### 活跃文件与符号',
  'src/auth.ts: login',
  '### 关键决策',
  '使用短期访问令牌',
  '### 下一步',
  '补齐限流测试',
].join('\n');

async function seed(service: SessionService, sessionId: string, rounds = 5): Promise<void> {
  const storage = service.storage;
  for (let index = 0; index < rounds; index += 1) {
    const turn = storage.createTurn({ id: `manual-${index}`, sessionId, providerId: 'p', modelId: 'main' });
    storage.upsertMessage({ id: `manual-u-${index}`, sessionId, turnId: turn.id, role: 'user', status: 'completed', content: `第 ${index} 轮需求 ` + 'u'.repeat(500) });
    storage.upsertMessage({ id: `manual-a-${index}`, sessionId, turnId: turn.id, role: 'assistant', status: 'completed', content: `第 ${index} 轮结论 ` + 'a'.repeat(500) });
    storage.updateTurn(turn.id, { status: 'completed' });
  }
}

function fixture(complete?: (request: CompleteOnceRequest) => Promise<CompleteOnceResult>, options: {
  settings?: Partial<AppSettings>;
  streamTurn?: ProviderPort['streamTurn'];
} = {}) {
  const ctx = createIsolatedTestContext('jsll-manual-compact-');
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true });
  const provider: ProviderPort = {
    name: 'manual-compact',
    ...(complete ? { completeOnceDetailed: vi.fn(complete) } : {}),
    async *streamTurn() {
      yield { type: 'text-delta', delta: '继续' };
      yield { type: 'finish', finishReason: 'stop' };
    },
    ...(options.streamTurn ? { streamTurn: options.streamTurn } : {}),
  };
  const settings = { ...DEFAULT_HOST_APP_SETTINGS, compressionModelOverride: null, ...options.settings };
  const service = new SessionService({ storage, providerPort: provider, readSettings: () => settings });
  storage.saveProviderConfig({ id: 'p', name: 'P', protocol: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1', defaultModelId: 'main',
    models: ['main', 'executor', 'backup', 'summary'],
    modelOptions: { main: { smart: false, overrides: { contextWindow: 128_000 } }, executor: { smart: false, overrides: { contextWindow: 128_000 } }, backup: { smart: false, overrides: { contextWindow: 128_000 } } } });
  const session = service.createSession({ workspaceRoot: ctx.workspaceDir });
  storage.setSessionModel(session.id, { providerId: 'p', modelId: 'main' });
  return { ctx, storage, provider, service, session, settings };
}

test('手动 /compact 用当前会话模型生成五段摘要并保留 focus', async () => {
  const complete = vi.fn(async (_request: CompleteOnceRequest): Promise<CompleteOnceResult> => ({ text: anchored, usage: null, truncated: false, finishReason: 'stop' }));
  const { ctx, storage, service, session } = fixture(complete);
  try {
    await seed(service, session.id);
    const stateKey = SESSION_COMPACT_KEY_PREFIX + session.id;
    storage.setAppState(stateKey, { compactedBeforeSeq: -1, summary: '', focus: null, compactedAt: '', droppedCount: 0, keptCount: 0 });
    const result = await service.compactSessionWithHooks({ sessionId: session.id, focus: '保留 JWT 轮换' });
    assert.equal(result.compacted, true);
    const saved = storage.getAppState(stateKey) as { summary: string; focus: string; compactedBeforeSeq: number };
    for (const heading of ['### 目标约束', '### 已验证事实', '### 活跃文件与符号', '### 关键决策', '### 下一步']) {
      assert.ok(saved.summary.includes(heading));
    }
    assert.ok(saved.summary.includes('保留 JWT 轮换'));
    assert.ok(saved.summary.length <= 4_000);
    assert.equal(saved.focus, '保留 JWT 轮换');
    assert.equal(complete.mock.calls[0]?.[0].modelId, 'main');
    assert.equal(complete.mock.calls[0]?.[0].maxOutputTokens, 1_536);
    assert.equal(complete.mock.calls[0]?.[0].operation, 'compact_summary');
    assert.equal(storage.getAppState(stateKey) !== undefined, true);
  } finally {
    service.disposeBackgroundCompactions();
    storage.close();
    ctx.cleanup();
  }
});

test('独立压缩模型优先；模型失败静默回退规则摘要且主会话可继续', async () => {
  const complete = vi.fn(async (): Promise<CompleteOnceResult> => { throw new Error('429'); });
  const { ctx, storage, provider, service, session } = fixture(complete);
  try {
    await seed(service, session.id);
    const original = provider.completeOnceDetailed;
    provider.completeOnceDetailed = vi.fn(async (request) => {
      assert.equal(request.modelId, 'summary');
      return original!(request);
    });
    const custom = new SessionService({ storage, providerPort: provider,
      readSettings: () => ({ ...DEFAULT_HOST_APP_SETTINGS, compressionModelOverride: { providerId: 'p', modelId: 'summary' } }) });
    const result = await custom.compactSessionWithHooks({ sessionId: session.id, focus: '保留错误码' });
    assert.equal(result.compacted, true);
    const saved = storage.getAppState(SESSION_COMPACT_KEY_PREFIX + session.id) as { summary: string };
    assert.ok(saved.summary.includes('[auto-compact]'));
    assert.ok(saved.summary.includes('保留错误码'));
    assert.equal(complete.mock.calls.length, 1);
    await custom.send({ sessionId: session.id, providerId: 'p', modelId: 'main', text: '失败后继续' });
  } finally {
    service.disposeBackgroundCompactions();
    storage.close();
    ctx.cleanup();
  }
});

test('连续手动压缩继承 focus 与早期摘要，并截断超长模型输出', async () => {
  const { ctx, storage, service, session } = fixture();
  const { state } = service as unknown as { state: SessionRuntimeState };
  state.providerPort.completeOnceDetailed = vi.fn(async (): Promise<CompleteOnceResult> => ({
    text: anchored.replace('保留登录与刷新流程', '新'.repeat(6_000)), usage: null, truncated: false, finishReason: 'stop',
  }));
  try {
    await seed(service, session.id);
    const key = SESSION_COMPACT_KEY_PREFIX + session.id;
    storage.setAppState(key, { compactedBeforeSeq: -1, summary: '早期登录决策', focus: '保留 JWT 轮换', compactedAt: '', droppedCount: 0, keptCount: 0 });
    const result = await service.compactSessionWithHooks({ sessionId: session.id });
    const saved = storage.getAppState(key) as { summary: string; focus: string | null };
    assert.equal(result.compacted, true);
    assert.equal(saved.focus, '保留 JWT 轮换');
    assert.ok(saved.summary.includes('保留 JWT 轮换'));
    assert.ok(saved.summary.includes('早期登录决策'));
    assert.ok(saved.summary.length <= 4_000);
  } finally {
    service.disposeBackgroundCompactions();
    storage.close();
    ctx.cleanup();
  }
});

test('非五段结构回退规则摘要，不接受缺段或额外段正文', async () => {
  const malformed = anchored.replace('### 下一步\n补齐限流测试', '');
  const { ctx, storage, service, session } = fixture();
  const { state } = service as unknown as { state: SessionRuntimeState };
  state.providerPort.completeOnceDetailed = vi.fn(async (): Promise<CompleteOnceResult> => ({
    text: `${malformed}\nINVALID-SECTIONS-MARKER`, usage: null, truncated: false, finishReason: 'stop',
  }));
  try {
    await seed(service, session.id);
    const key = SESSION_COMPACT_KEY_PREFIX + session.id;
    storage.setAppState(key, { compactedBeforeSeq: -1, summary: '早期登录决策', focus: '保留 JWT 轮换', compactedAt: '', droppedCount: 0, keptCount: 0 });
    const result = await service.compactSessionWithHooks({ sessionId: session.id });
    const saved = storage.getAppState(key) as { summary: string };
    assert.equal(result.compacted, true);
    assert.equal(saved.summary.includes('INVALID-SECTIONS-MARKER'), false, '结构不符的模型正文不得进入接力摘要');
    assert.equal(saved.summary.includes('### 下一步'), false, '缺失末尾段不得伪装成完整五段摘要');
    assert.ok(saved.summary.includes('[auto-compact]'), '必须回退规则摘要');
    assert.ok(saved.summary.includes('早期登录决策'));
    assert.ok(saved.summary.includes('保留 JWT 轮换'));
  } finally {
    service.disposeBackgroundCompactions();
    storage.close();
    ctx.cleanup();
  }
});

test('供应商标记截断时回退规则摘要，不接受不完整五段正文', async () => {
  const { ctx, storage, service, session } = fixture();
  const { state } = service as unknown as { state: SessionRuntimeState };
  state.providerPort.completeOnceDetailed = vi.fn(async (): Promise<CompleteOnceResult> => ({
    text: `${anchored}
TRUNCATED-MARKER`, usage: null, truncated: true, finishReason: 'stop',
  }));
  try {
    await seed(service, session.id);
    const key = SESSION_COMPACT_KEY_PREFIX + session.id;
    storage.setAppState(key, { compactedBeforeSeq: -1, summary: '早期登录决策', focus: '保留 JWT 轮换', compactedAt: '', droppedCount: 0, keptCount: 0 });
    const result = await service.compactSessionWithHooks({ sessionId: session.id });
    const saved = storage.getAppState(key) as { summary: string };
    assert.equal(result.compacted, true);
    assert.equal(saved.summary.includes('TRUNCATED-MARKER'), false);
    assert.ok(saved.summary.includes('[auto-compact]'));
    assert.ok(saved.summary.includes('早期登录决策'));
    assert.ok(saved.summary.includes('保留 JWT 轮换'));
  } finally {
    service.disposeBackgroundCompactions();
    storage.close();
    ctx.cleanup();
  }
});

test('活跃轮次拒绝手动压缩且磁盘游标不变；同步入口仍返回规则摘要', async () => {
  const { ctx, storage, service, session } = fixture();
  try {
    await seed(service, session.id);
    const result = service.compactSession({ sessionId: session.id, focus: '同步入口' });
    assert.equal(result.compacted, true);
    const before = storage.getAppState(SESSION_COMPACT_KEY_PREFIX + session.id);
    storage.updateSessionStatus(session.id, 'running', 'manual-live');
    await expect(service.compactSessionWithHooks({ sessionId: session.id })).rejects.toThrow();
    assert.deepEqual(storage.getAppState(SESSION_COMPACT_KEY_PREFIX + session.id), before);
    storage.updateSessionStatus(session.id, 'completed', null);
  } finally {
    service.disposeBackgroundCompactions();
    storage.close();
    ctx.cleanup();
  }
});
