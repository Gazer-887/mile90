import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { HostAppRuntime } from '../../src/host/app-runtime.js';

function makeFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/, ''),
  };
}

function createTempEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-draft-test-'));
  const dataDir = path.join(root, 'data');
  const vaultDir = path.join(root, 'vault');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(vaultDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'ok\n', 'utf8');
  return {
    dataDir,
    vaultDir,
    cleanup: () => {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    },
  };
}

test('未保存草稿带临时 Key、无 modelId、逐面拉取合并去重且不落盘缓存', async () => {
  const env = createTempEnv();
  const tempKey = 'tp-draft-temp-key-445566';
  const seenRequests: Array<{ url: string; auth: string | null; xApiKey: string | null }> = [];

  const mockFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const headers = new Headers(init?.headers);
    seenRequests.push({
      url,
      auth: headers.get('authorization'),
      xApiKey: headers.get('x-api-key'),
    });
    if (url === 'https://oai.draft.example/v2/models') {
      return new Response(
        JSON.stringify({
          data: [{ id: 'shared-model' }, { id: 'oai-only-model' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === 'https://ant.draft.example/anthropic/v1/models') {
      return new Response(
        JSON.stringify({
          data: [{ id: 'shared-model' }, { id: 'ant-only-model' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }
    if (url === 'https://broken.draft.example/v1/models') {
      return new Response(
        JSON.stringify({ error: { message: `bad key ${tempKey}` } }),
        { status: 500, headers: { 'Content-Type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const runtime = HostAppRuntime.create({
    kind: 'desktop',
    explicitDataDir: env.dataDir,
    testMode: true,
    safeStorage: makeFakeSafeStorage(),
    vaultPaths: [env.vaultDir],
    fetchImpl: mockFetch,
  });

  try {
    // 1. 纯草稿（数据库中不存在 draft-qianfan、无凭证、无 modelId），三面中两面成功一面失败
    const res = await runtime.testProviderConnection({
      providerId: 'draft-qianfan',
      apiKey: tempKey,
      persistCache: false,
      faces: [
        { protocol: 'openai-compatible', baseUrl: 'https://oai.draft.example/v2', authMode: 'bearer' },
        { protocol: 'anthropic', baseUrl: 'https://ant.draft.example/anthropic', authMode: 'x-api-key' },
        { protocol: 'openai-responses', baseUrl: 'https://broken.draft.example/v1', authMode: 'bearer' },
      ],
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, 'connected');
    assert.equal(res.modelId, null);
    assert.deepEqual(
      (res.models ?? []).map((m) => m.modelId),
      ['shared-model', 'oai-only-model', 'ant-only-model'],
    );
    // 失败面不阻塞可用面，并在汇总信息中如实附带部分面失败原因（且脱敏不泄漏临时 Key）
    assert.ok(res.message.includes('3'));
    assert.ok(res.message.includes('openai-responses'));
    assert.equal(res.message.includes(tempKey), false);

    // 校验各面鉴权头相互独立
    const oReq = seenRequests.find((r) => r.url.includes('oai.draft.example'));
    const aReq = seenRequests.find((r) => r.url.includes('ant.draft.example'));
    assert.equal(oReq?.auth, `Bearer ${tempKey}`);
    assert.equal(oReq?.xApiKey, null);
    assert.equal(aReq?.xApiKey, tempKey);
    assert.equal(aReq?.auth, null);

    // 2. persistCache: false 不写凭证库、不写模型缓存文件与 app_state
    assert.equal(runtime.storage.getProviderConfig('draft-qianfan'), null);
    assert.equal((await runtime.service.hasProviderKey('draft-qianfan')).hasKey, false);
    assert.deepEqual(await runtime.listModelMetadata('draft-qianfan'), []);
    const cacheFile = path.join(runtime.layout.storageDir, 'model-cache.json');
    assert.equal(fs.existsSync(cacheFile), false);
    const appStateCache = runtime.storage.getAppState('model_metadata_cache_v1') as
      | { providers?: Record<string, unknown> }
      | undefined;
    assert.equal(appStateCache?.providers?.['draft-qianfan'], undefined);
  } finally {
    runtime.dispose();
    env.cleanup();
  }
});

test('已保存多面配置：未指定 protocol 时逐面拉取合并；persistCache=false 不覆盖既有缓存', async () => {
  const env = createTempEnv();
  const mockFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === 'https://o.saved.example/v1/models') {
      return new Response(JSON.stringify({ data: [{ id: 'model-o' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url === 'https://a.saved.example/v1/models') {
      return new Response(JSON.stringify({ data: [{ id: 'model-a' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const runtime = HostAppRuntime.create({
    kind: 'desktop',
    explicitDataDir: env.dataDir,
    testMode: true,
    safeStorage: makeFakeSafeStorage(),
    vaultPaths: [env.vaultDir],
    fetchImpl: mockFetch,
  });

  try {
    await runtime.service.saveProviderConfig({
      id: 'multi-saved',
      name: 'Multi Saved',
      protocol: 'openai-compatible',
      baseUrl: 'https://o.saved.example/v1',
      defaultModelId: 'model-o',
      faces: [
        { protocol: 'openai-compatible', baseUrl: 'https://o.saved.example/v1' },
        { protocol: 'anthropic', baseUrl: 'https://a.saved.example', authMode: 'x-api-key' },
      ],
    });
    await runtime.service.setProviderKey({
      providerId: 'multi-saved',
      apiKey: 'sk-saved-123456',
    });

    // 先不指定 protocol 覆盖：逐面拉取合并，且落盘缓存
    const fullRes = await runtime.testProviderConnection({ providerId: 'multi-saved' });
    assert.equal(fullRes.ok, true);
    assert.deepEqual(
      (fullRes.models ?? []).map((m) => m.modelId),
      ['model-o', 'model-a'],
    );
    assert.deepEqual(
      (await runtime.listModelMetadata('multi-saved')).map((m) => m.modelId),
      ['model-o', 'model-a'],
    );

    // 草稿改了面地址且 persistCache=false：不覆盖已存的 ['model-o', 'model-a'] 缓存
    const draftRes = await runtime.testProviderConnection({
      providerId: 'multi-saved',
      protocol: 'anthropic',
      baseUrl: 'https://a.saved.example',
      authMode: 'x-api-key',
      persistCache: false,
    });
    assert.equal(draftRes.ok, true);
    assert.deepEqual(
      (draftRes.models ?? []).map((m) => m.modelId),
      ['model-a'],
    );
    assert.deepEqual(
      (await runtime.listModelMetadata('multi-saved')).map((m) => m.modelId),
      ['model-o', 'model-a'],
    );
  } finally {
    runtime.dispose();
    env.cleanup();
  }
});
