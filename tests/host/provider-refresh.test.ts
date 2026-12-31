import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import type { ModelMetadata } from '../../src/shared/desktop.js';
import {
  createTestHostRuntime,
  type ProviderHostCapabilities,
} from '../../src/host/app-runtime.js';

function makeFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''),
  };
}

function createTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-refresh-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');
  return {
    dataDir,
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

function model(providerId: string, modelId: string): ModelMetadata {
  return {
    providerId,
    modelId,
    displayName: modelId,
    contextWindowTokens: null,
    reasoningEfforts: null,
    defaultReasoningEffort: null,
    supportsStreaming: true,
    supportsReasoning: null,
    supportsToolCalling: null,
  };
}

function createRuntime(dataDir: string, listModels: ProviderHostCapabilities['listModels']) {
  const capabilities: ProviderHostCapabilities = {
    listModels,
    testConnection: async () => ({ ok: false, message: '未使用', latencyMs: null }),
    probeProtocols: async () => ({ ok: false, message: '未使用', faces: [] }),
  };
  return createTestHostRuntime({
    kind: 'desktop',
    explicitDataDir: dataDir,
    safeStorage: makeFakeSafeStorage(),
    vaultPaths: [],
    providerCapabilities: capabilities,
  });
}

/** 远程端点刷新前必须先有 Key；测试里写入一个合成 Key，不涉及真实凭证。 */
async function seedKey(runtime: ReturnType<typeof createRuntime>, providerId = 'deepseek') {
  await runtime.service.setProviderKey({ providerId, apiKey: 'test-fake-key' });
}

test('刷新模型清单成功时落盘缓存并可被 listModelMetadata 读回', async () => {
  const env = createTempEnv();
  const runtime = createRuntime(env.dataDir, async (providerId) => [
    model(providerId ?? 'deepseek', 'deepseek-flash'),
    model(providerId ?? 'deepseek', 'deepseek-v4-pro'),
  ]);
    await seedKey(runtime);
  try {
    const result = await runtime.refreshProviderModels('deepseek');
    assert.equal(result.ok, true);
    assert.equal(result.models.length, 2);
    assert.equal(result.message.includes('2'), true);

    const listed = await runtime.listModelMetadata('deepseek');
    assert.deepEqual(listed.map((m) => m.modelId), ['deepseek-flash', 'deepseek-v4-pro']);
  } finally {
    runtime.dispose();
    env.cleanup();
  }
});

test('刷新失败时如实返回原因，不清空已有缓存', async () => {
  const env = createTempEnv();
  let fail = false;
  const runtime = createRuntime(env.dataDir, async (providerId) => {
    if (fail) throw new Error('端点返回 500');
    return [model(providerId ?? 'deepseek', 'deepseek-flash')];
  });
    await seedKey(runtime);
  try {
    assert.equal((await runtime.refreshProviderModels('deepseek')).ok, true);
    fail = true;

    const failed = await runtime.refreshProviderModels('deepseek');
    assert.equal(failed.ok, false);
    assert.equal(failed.models.length, 0);
    assert.equal(failed.message.includes('500'), true);

    // 原有缓存必须保留，不能因一次刷新失败丢失模型清单。
    const listed = await runtime.listModelMetadata('deepseek');
    assert.deepEqual(listed.map((m) => m.modelId), ['deepseek-flash']);
  } finally {
    runtime.dispose();
    env.cleanup();
  }
});

test('端点可用但未返回目录时沿用上次缓存并说明', async () => {
  const env = createTempEnv();
  let empty = false;
  const runtime = createRuntime(env.dataDir, async (providerId) =>
    empty ? [] : [model(providerId ?? 'deepseek', 'deepseek-flash')],
  );
    await seedKey(runtime);
  try {
    await runtime.refreshProviderModels('deepseek');
    empty = true;
    const result = await runtime.refreshProviderModels('deepseek');
    assert.equal(result.ok, true);
    assert.equal(result.models.length, 1);
    assert.equal(result.message.includes('沿用'), true);
  } finally {
    runtime.dispose();
    env.cleanup();
  }
});

test('本地回环端点未存 Key 时仍可读回已同步的模型元数据', async () => {
  const env = createTempEnv();
  const runtime = createRuntime(env.dataDir, async (providerId) => [
    model(providerId ?? 'magpie', 'auto/deepseek-v4.1-flash'),
  ]);
  try {
    await runtime.service.saveProviderConfig({
      id: 'magpie',
      name: '本地网关',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:3425/v1',
      defaultModelId: 'auto/deepseek-v4.1-flash',
    });
    // 既没有 Key，也不写凭证：本地回环端点按免 Key 口径处理。
    assert.equal((await runtime.refreshProviderModels('magpie')).ok, true);
    const listed = await runtime.listModelMetadata('magpie');
    assert.deepEqual(
      listed.map((m) => m.modelId),
      ['auto/deepseek-v4.1-flash'],
    );
  } finally {
    runtime.dispose();
    env.cleanup();
  }
});

test('未保存的供应商不会触发刷新', async () => {
  const env = createTempEnv();
  const runtime = createRuntime(env.dataDir, async () => {
    throw new Error('不应被调用');
  });
  try {
    const result = await runtime.refreshProviderModels('not-saved-provider');
    assert.equal(result.ok, false);
    assert.equal(result.message.includes('未找到'), true);
    assert.equal(result.models.length, 0);
  } finally {
    runtime.dispose();
    env.cleanup();
  }
});
