import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'vitest';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { SaveProviderConfigInput } from '../../src/shared/contracts.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';

const baseInput: SaveProviderConfigInput = {
  id: 'custom-provider',
  name: '自定义供应商',
  protocol: 'openai-compatible',
  baseUrl: 'https://api.example.com/v1',
  defaultModelId: 'model-a',
  models: ['model-a', 'model-b'],
};

test('模型级配置随供应商保存、读取与重开持久化', () => {
  const ctx = createIsolatedTestContext('jiushililu-model-options-');
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    try {
      const saved = storage.saveProviderConfig({
        ...baseInput,
        modelOptions: {
          'model-a': {
            smart: false,
            overrides: {
              contextWindow: 200_000,
              reasoningLevels: ['low', 'high'],
              reasoningMap: '{"reasoning":{"effort":reasoningLevel}}',
            },
          },
          'model-b': { smart: true, overrides: { maxOutputTokens: null } },
        },
      });
      assert.equal(saved.modelOptions?.['model-a'].smart, false);
      assert.equal(saved.modelOptions?.['model-a'].overrides.contextWindow, 200_000);
      assert.deepEqual(saved.modelOptions?.['model-a'].overrides.reasoningLevels, ['low', 'high']);
      assert.equal(saved.modelOptions?.['model-b'].overrides.maxOutputTokens, null);

      const listed = storage.listProviderConfigs();
      assert.equal(listed.length, 1);
      assert.deepEqual(listed[0].modelOptions, saved.modelOptions);
    } finally {
      storage.close();
    }

    const reopened = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    try {
      const config = reopened.getProviderConfig('custom-provider');
      assert.equal(config?.modelOptions?.['model-a'].overrides.contextWindow, 200_000);
      // 极简库缺 messages/team_templates，v20/v21 按规则跳过，这里只断言迁到了 v4 之后。
    assert.ok(reopened.getStorageMeta().schemaVersion >= 4);
    } finally {
      reopened.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('模型级配置为整体替换语义：缺省落空，显式空对象清空', () => {
  const ctx = createIsolatedTestContext('jiushililu-model-options-');
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    try {
      const plain = storage.saveProviderConfig(baseInput);
      assert.equal(plain.modelOptions, undefined);

      storage.saveProviderConfig({
        ...baseInput,
        modelOptions: { 'model-a': { smart: true, overrides: { contextWindow: 4096 } } },
      });
      // 后续仅改模型的保存（不带 modelOptions）按整体替换语义落盘：
      // 调用方须携带完整 modelOptions；此处验证显式传入可清空。
      const cleared = storage.saveProviderConfig({ ...baseInput, modelOptions: {} });
      assert.deepEqual(cleared.modelOptions, {});
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('v2 旧库迁移到 v4：旧供应商数据保留，模型级配置缺省', () => {
  const ctx = createIsolatedTestContext('jiushililu-model-options-');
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
        (2, '002_provider_configs_ext', '2026-11-13T00:00:00.000Z');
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
        models_json TEXT
      );
      INSERT INTO provider_configs (
        id, name, protocol, base_url, default_model_id, updated_at, models_json
      ) VALUES (
        'legacy-provider', '旧供应商', 'openai-compatible',
        'https://api.example.com/v1', 'legacy-model', '2026-11-13T00:00:00.000Z',
        '["legacy-model"]'
      );
    `);
    legacy.close();

    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    try {
      // 同上：极简库跳过后两个迁移，不能拿全局版本号当断言。
    assert.ok(storage.getStorageMeta().schemaVersion >= 4);
      const config = storage.getProviderConfig('legacy-provider');
      assert.equal(config?.name, '旧供应商');
      assert.deepEqual(config?.models, ['legacy-model']);
      assert.equal(config?.modelOptions, undefined);

      storage.saveProviderConfig({
        id: 'legacy-provider',
        name: '旧供应商',
        protocol: 'openai-compatible',
        baseUrl: 'https://api.example.com/v1',
        defaultModelId: 'legacy-model',
        models: ['legacy-model'],
        modelOptions: { 'legacy-model': { smart: true, overrides: { contextWindow: 8192 } } },
      });
      assert.equal(
        storage.getProviderConfig('legacy-provider')?.modelOptions?.['legacy-model'].overrides.contextWindow,
        8192,
      );
    } finally {
      storage.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('损坏的模型级配置 JSON 不抛错，按缺省处理', () => {
  const ctx = createIsolatedTestContext('jiushililu-model-options-');
  try {
    const storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    try {
      storage.saveProviderConfig({
        ...baseInput,
        modelOptions: { 'model-a': { smart: true, overrides: {} } },
      });
    } finally {
      storage.close();
    }

    const dbPath = path.join(ctx.dataDir, 'jiushililu.db');
    const raw = new DatabaseSync(dbPath);
    raw.prepare('UPDATE provider_configs SET model_options_json = ? WHERE id = ?').run('{bad json', 'custom-provider');
    raw.close();

    const reopened = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
    });
    try {
      const config = reopened.getProviderConfig('custom-provider');
      assert.equal(config?.name, '自定义供应商');
      assert.equal(config?.modelOptions, undefined);
      assert.deepEqual(config?.models, ['model-a', 'model-b']);
    } finally {
      reopened.close();
    }
  } finally {
    ctx.cleanup();
  }
});

test('IPC 边界校验：非法模型级配置被拒绝，合法覆盖通过', async () => {
  const { saveProviderConfigInputSchema } = await import('../../src/host/ipc-schemas.js');
  const valid = {
    ...baseInput,
    modelOptions: {
      'model-a': {
        smart: false,
        overrides: {
          contextWindow: 4096,
          maxOutputTokens: null,
          inputModalities: ['text', 'image'],
          capabilities: { toolCall: false },
          reasoningLevels: ['low', 'high'],
          reasoningMap: '{"reasoning":{"effort":reasoningLevel}}',
          maxOutputTokensMap: null,
        },
      },
    },
  };
  assert.equal(saveProviderConfigInputSchema.safeParse(valid).success, true);

  const badCases: Array<Record<string, unknown>> = [
    { 'model-a': { smart: 'yes', overrides: {} } },
    { 'model-a': { smart: true, overrides: { contextWindow: -1 } } },
    { 'model-a': { smart: true, overrides: { contextWindow: 1.5 } } },
    { 'model-a': { smart: true, overrides: { reasoningLevels: ['high', 'high'] } } },
    { 'model-a': { smart: true, overrides: { reasoningLevels: [''] } } },
    { 'model-a': { smart: true, overrides: { inputModalities: ['smell'] } } },
    { 'model-a': { smart: true, overrides: { capabilities: { toolCall: 'true' } } } },
    { 'model-a': { smart: true, overrides: { unknownField: 1 } } },
    { 'model-a': { smart: true, overrides: {}, extra: 1 } },
  ];
  for (const modelOptions of badCases) {
    const result = saveProviderConfigInputSchema.safeParse({ ...baseInput, modelOptions });
    assert.equal(result.success, false, JSON.stringify(modelOptions));
  }
});
