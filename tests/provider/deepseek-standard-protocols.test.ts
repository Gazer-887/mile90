import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vitest';
import { validateGenericProviderConfig } from '../../src/core/provider/config.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { getProviderPreset } from '../../src/shared/provider-presets.js';
import type { StoredProviderConfig } from '../../src/core/provider/types.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';

test('DeepSeek 官方是标准协议：预设三面且默认 Anthropic 面', () => {
  const preset = getProviderPreset('deepseek');
  assert.ok(preset);
  assert.deepEqual(
    preset.faces.map((face) => face.protocol),
    ['anthropic', 'openai-compatible', 'openai-responses'],
  );
  assert.equal(preset.faces[0].baseUrlTemplate, 'https://api.deepseek.com/anthropic');
  assert.equal(preset.faces[0].modelsUrl, 'https://api.deepseek.com/models');
  // 三面共用官方模型目录地址（无 /v1 前缀）。
  for (const face of preset.faces) {
    assert.equal(face.modelsUrl, 'https://api.deepseek.com/models');
  }
});

test('v4 迁移：旧 deepseek 协议行迁成原生三面（默认 A 面，preset 归位）', () => {
  const ctx = createIsolatedTestContext('jiushililu-deepseek-migrate-');
  try {
    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
      INSERT INTO schema_migrations (version, name, applied_at) VALUES
        (1, '001_initial', '2026-11-13T00:00:00.000Z'),
        (2, '002_provider_configs_ext', '2026-11-13T00:00:00.000Z'),
        (3, '003_provider_model_options', '2026-11-13T00:00:00.000Z');
      CREATE TABLE provider_configs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL,
        base_url TEXT NOT NULL,
        default_model_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        auth_mode TEXT,
        request_identity TEXT,
        preset_id TEXT,
        models_json TEXT,
        model_options_json TEXT
      );
      INSERT INTO provider_configs (
        id, name, protocol, base_url, default_model_id, updated_at, models_json
      ) VALUES (
        'deepseek', 'DeepSeek 官方', 'deepseek',
        'https://api.deepseek.com', 'deepseek-flash', '2026-11-13T00:00:00.000Z',
        '["deepseek-flash"]'
      );
    `);
    legacy.close();

    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    try {
      // 这两个 fixture 是只含 providers 的极简库（没有 messages / team_templates），
    // v20/v21 按「缺表不记版本」的规则跳过，所以这里只断言「至少迁到了 v4」。
    assert.ok(storage.getStorageMeta().schemaVersion >= 4, '至少迁到 v4');
      const config = storage.getProviderConfig('deepseek');
      assert.ok(config);
      assert.equal(config.protocol, 'anthropic');
      assert.equal(config.baseUrl, 'https://api.deepseek.com/anthropic');
      assert.equal(config.presetId, 'deepseek');
      assert.deepEqual(
        config.faces?.map((face) => face.protocol),
        ['anthropic', 'openai-compatible', 'openai-responses'],
      );
      // 旧配置的模型清单保留。
      assert.deepEqual(config.models, ['deepseek-flash']);
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

function deepseekFacesConfig(): StoredProviderConfig {
  return {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'anthropic',
    baseUrl: 'https://api.deepseek.com/anthropic',
    faces: [
      {
        protocol: 'anthropic',
        baseUrl: 'https://api.deepseek.com/anthropic',
        modelsUrl: 'https://api.deepseek.com/models',
        authMode: 'x-api-key',
      },
      {
        protocol: 'openai-compatible',
        baseUrl: 'https://api.deepseek.com',
        modelsUrl: 'https://api.deepseek.com/models',
        authMode: 'bearer',
      },
    ],
    defaultModelId: 'deepseek-flash',
    authMode: 'x-api-key',
    requestIdentity: 'default',
    presetId: 'deepseek',
    updatedAt: '2026-11-17T00:00:00.000Z',
  };
}

test('模型协议归属决定生效面：声明的面存在时按它校验', () => {
  const config = deepseekFacesConfig();
  config.modelProtocols = { 'deepseek-flash': { defaultProtocol: 'openai-compatible' } };
  const validated = validateGenericProviderConfig(config, 'deepseek', {
    modelId: 'deepseek-flash',
  });
  assert.equal(validated.protocol, 'openai-compatible');
  assert.equal(validated.baseUrl, 'https://api.deepseek.com');
  assert.equal(validated.authMode, 'bearer');
  assert.equal(validated.modelsUrl, 'https://api.deepseek.com/models');
});

test('未声明的协议面：硬报错并引导补面，绝不静默换面', () => {
  const config = deepseekFacesConfig();
  config.modelProtocols = { 'gpt-x': { defaultProtocol: 'openai-responses' } };
  assert.throws(
    () => validateGenericProviderConfig(config, 'deepseek', { modelId: 'gpt-x' }),
    /未声明 openai-responses 协议面/,
  );
});

test('pathMode=as-is 的面原样拼接后缀（不补 /v1）', () => {
  const config = deepseekFacesConfig();
  config.protocol = 'anthropic';
  config.baseUrl = 'https://opencode.ai/zen';
  config.faces = [
    {
      protocol: 'anthropic',
      baseUrl: 'https://opencode.ai/zen',
      pathMode: 'as-is',
      authMode: 'x-api-key',
    },
  ];
  const validated = validateGenericProviderConfig(config, 'deepseek');
  assert.equal(validated.protocol, 'anthropic');
  assert.equal(validated.pathMode, 'as-is');
});

test('保留语义：不带 faces 的保存保留多面，且默认面同步为顶层新值（投影不漂移）', () => {
  const ctx = createIsolatedTestContext('jiushililu-provider-faces-');
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    try {
      storage.saveProviderConfig({
        id: 'multi',
        name: 'Multi',
        protocol: 'anthropic',
        baseUrl: 'https://api.example.com/anthropic',
        defaultModelId: 'm1',
        faces: [
          { protocol: 'anthropic', baseUrl: 'https://api.example.com/anthropic' },
          { protocol: 'openai-compatible', baseUrl: 'https://api.example.com/v1' },
        ],
      });

      // 模型补丁式保存：不带 faces，只更新模型 → 原有面必须保留。
      storage.saveProviderConfig({
        id: 'multi',
        name: 'Multi',
        protocol: 'anthropic',
        baseUrl: 'https://api.example.com/anthropic',
        defaultModelId: 'm1',
        models: ['m1', 'm2'],
      });
      let cfg = storage.getProviderConfig('multi');
      assert.equal(cfg?.faces?.length, 2, 'faces 应保留');
      assert.deepEqual(cfg?.models, ['m1', 'm2']);

      // 用户改顶层地址（不带 faces）：默认面必须同步，否则实际请求仍发往旧面。
      storage.saveProviderConfig({
        id: 'multi',
        name: 'Multi',
        protocol: 'anthropic',
        baseUrl: 'https://gateway.local/anthropic',
        defaultModelId: 'm1',
      });
      cfg = storage.getProviderConfig('multi');
      assert.equal(cfg?.baseUrl, 'https://gateway.local/anthropic');
      assert.equal(
        cfg?.faces?.[0]?.baseUrl,
        'https://gateway.local/anthropic',
        '默认面必须同步为新地址',
      );
      assert.equal(cfg?.faces?.length, 2, '其余面保留');

      // 运行期按面解析：改地址后 streamTurn 取到的默认面就是新地址。
      const validated = validateGenericProviderConfig(cfg, 'multi', { modelId: 'm1' });
      assert.equal(validated.protocol, 'anthropic');
      assert.equal(validated.baseUrl, 'https://gateway.local/anthropic');
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});
