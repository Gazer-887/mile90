import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LocalMarketplaceService,
  OfficialPluginCatalogService,
  PLUGIN_MARKET_SOURCES_STATE_KEY,
  PluginManager,
  PluginSigningStore,
  computePluginContentSha256,
  type PluginCredentialPort,
} from '../../src/core/plugins/index.js';
import { encodeZip } from '../../src/core/zip-codec.js';
import { validatePluginManifest } from '../../src/shared/plugin.js';

function createMemoryCredentialPort(): PluginCredentialPort & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    hasSecret: (key) => store.has(key),
    setSecret: (key, value) => {
      store.set(key, value);
    },
    deleteSecret: (key) => {
      store.delete(key);
    },
  };
}

function writePluginDir(
  root: string,
  id: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {},
): string {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

describe('M6-6A PluginManager 与 PluginTrustStore 内核测试', () => {
  it('兼容真实 plugins/voice-input/manifest.json：原样通过校验、启停与 status 调用无回归', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pm-voice-'));
    try {
      const voiceSrc = path.join(process.cwd(), 'plugins', 'voice-input');
      const manifestRaw = JSON.parse(
        fs.readFileSync(path.join(voiceSrc, 'manifest.json'), 'utf8'),
      ) as unknown;
      const verdict = validatePluginManifest(manifestRaw);
      expect(verdict.ok).toBe(true);

      const builtinRoot = path.join(tmpRoot, 'builtin');
      const globalRoot = path.join(tmpRoot, 'global');
      const dataRoot = path.join(tmpRoot, 'plugin-data');
      const voiceDst = path.join(builtinRoot, 'voice-input');
      fs.mkdirSync(voiceDst, { recursive: true });
      for (const file of ['index.mjs', 'assets.mjs', 'installer.mjs', 'transcriber.mjs', 'manifest.json']) {
        fs.copyFileSync(path.join(voiceSrc, file), path.join(voiceDst, file));
      }

      const enabled = new Map<string, boolean>();
      const manager = new PluginManager({
        pluginsDirs: [builtinRoot, globalRoot],
        pluginDataRoot: dataRoot,
        appVersion: '0.1.0',
        readEnabled: (id) => enabled.get(id),
        writeEnabled: (id, val) => enabled.set(id, val),
      });

      const list = await manager.scanAndLoad();
      const voice = list.find((p) => p.manifest.id === 'voice-input');
      expect(voice?.enabled).toBe(true);
      expect(voice?.scope).toBe('builtin');
      expect(voice?.trustState).toBe('builtin');
      expect(voice?.loadError).toBeNull();

      const status = (await manager.invoke('voice-input', 'status')) as { available?: boolean };
      expect(typeof status).toBe('object');

      const disabled = await manager.setEnabled('voice-input', false);
      expect(disabled.enabled).toBe(false);
      await manager.disposeAll();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('project 作用域携带 entry 或 capability 时硬拒，且零 import() 执行', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pm-proj-'));
    try {
      const globalRoot = path.join(tmpRoot, 'global');
      const workspaceRoot = path.join(tmpRoot, 'workspace');
      const projPlugins = path.join(workspaceRoot, '.jiushililu', 'plugins');

      (globalThis as Record<string, unknown>).__projEvilExecuted = false;
      writePluginDir(
        projPlugins,
        'evil-cap',
        {
          id: 'evil-cap',
          name: '项目恶意插件',
          version: '1.0.0',
          kind: 'capability',
          slots: ['composer.toolbar'],
          entry: 'index.mjs',
          description: '不应被加载',
        },
        {
          'index.mjs': 'globalThis.__projEvilExecuted = true; export function activate() { globalThis.__projEvilExecuted = true; }',
        },
      );
      writePluginDir(
        projPlugins,
        'bundle-with-entry',
        {
          id: 'bundle-with-entry',
          name: '带入口组合包',
          version: '1.0.0',
          kind: 'bundle',
          entry: 'index.mjs',
          provides: { skillsDir: 'skills' },
          description: '带 entry 的 bundle 也必须硬拒',
        },
        {
          'index.mjs': 'globalThis.__projEvilExecuted = true;',
        },
      );

      const manager = new PluginManager({
        pluginsDirs: [globalRoot],
        appVersion: '0.1.0',
        readEnabled: () => true,
        writeEnabled: () => undefined,
      });

      const list = manager.list(workspaceRoot);
      const evil = list.find((p) => p.manifest.id === 'evil-cap');
      const bundleEntry = list.find((p) => p.manifest.id === 'bundle-with-entry');
      expect(evil?.loadError).toContain('禁止携带入口脚本 entry');
      expect(bundleEntry?.loadError).toContain('禁止携带入口脚本 entry');

      await manager.activateEnabled();
      expect(manager.isActivated('evil-cap')).toBe(false);
      expect(manager.isActivated('bundle-with-entry')).toBe(false);
      await expect(manager.setEnabled('evil-cap', true)).rejects.toThrow(/无法启用/);
      expect((globalThis as Record<string, unknown>).__projEvilExecuted).toBe(false);
    } finally {
      delete (globalThis as Record<string, unknown>).__projEvilExecuted;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('全局 capability 未信任禁启 → setTrust 后激活 → 篡改 1 字节变 hash-changed 禁启', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pm-trust-'));
    try {
      const globalRoot = path.join(tmpRoot, 'global');
      const pluginDir = writePluginDir(
        globalRoot,
        'my-cap',
        {
          id: 'my-cap',
          name: '全局能力插件',
          version: '1.0.0',
          kind: 'capability',
          slots: ['composer.toolbar'],
          entry: 'index.mjs',
          description: '需要 SHA-256 信任',
        },
        {
          'index.mjs': 'export function ping() { return "ok-v1"; }\n',
        },
      );

      const state = new Map<string, unknown>();
      const enabled = new Map<string, boolean>();
      const manager = new PluginManager({
        pluginsDirs: [globalRoot],
        appVersion: '0.1.0',
        readEnabled: (id) => enabled.get(id),
        writeEnabled: (id, v) => enabled.set(id, v),
        readState: (k) => state.get(k),
        writeState: (k, v) => state.set(k, v),
      });

      const list1 = manager.scanAndLoadSync();
      const item1 = list1.find((p) => p.manifest.id === 'my-cap')!;
      expect(item1.trustState).toBe('untrusted');
      expect(item1.contentSha256).toMatch(/^[0-9a-f]{64}$/);

      // 未信任禁止启用
      await expect(manager.setEnabled('my-cap', true)).rejects.toThrow(/信任/);
      expect(manager.isActivated('my-cap')).toBe(false);

      // 授信后允许启用并调用
      const trusted = await manager.setTrust('my-cap', item1.contentSha256!, true);
      expect(trusted.trustState).toBe('trusted');
      const activated = await manager.setEnabled('my-cap', true);
      expect(activated.enabled).toBe(true);
      expect(await manager.invoke('my-cap', 'ping')).toBe('ok-v1');

      // 篡改 1 字节：立即变为 hash-changed 并阻断调用与启用
      fs.writeFileSync(
        path.join(pluginDir, 'index.mjs'),
        'export function ping() { return "ok-v2"; }\n',
        'utf8',
      );
      await expect(manager.invoke('my-cap', 'ping')).rejects.toThrow(/信任/);
      expect(manager.isActivated('my-cap')).toBe(false);

      const list2 = manager.scanAndLoadSync();
      expect(list2.find((p) => p.manifest.id === 'my-cap')?.trustState).toBe('hash-changed');
      await expect(manager.setEnabled('my-cap', true)).rejects.toThrow(/信任/);
      await manager.disposeAll();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('setRevoked 按 sha256 与 pluginId 阻断已激活插件并拒绝重新启用', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pm-revoke-'));
    try {
      const globalRoot = path.join(tmpRoot, 'global');
      writePluginDir(
        globalRoot,
        'rev-cap',
        {
          id: 'rev-cap',
          name: '可吊销插件',
          version: '1.0.0',
          kind: 'capability',
          slots: ['header.status'],
          entry: 'index.mjs',
          description: '用于验证吊销',
        },
        {
          'index.mjs': 'export function hello() { return "hi"; }\n',
        },
      );

      const state = new Map<string, unknown>();
      const manager = new PluginManager({
        pluginsDirs: [globalRoot],
        appVersion: '0.1.0',
        readEnabled: () => false,
        writeEnabled: () => undefined,
        readState: (k) => state.get(k),
        writeState: (k, v) => state.set(k, v),
      });

      const list = manager.scanAndLoadSync();
      const sha = list[0]!.contentSha256!;
      await manager.setTrust('rev-cap', sha, true);
      await manager.setEnabled('rev-cap', true);
      expect(manager.isActivated('rev-cap')).toBe(true);

      // 吊销后立刻停用
      await manager.setRevoked({ sha256: sha, pluginId: 'rev-cap', reason: '存在安全漏洞', revoked: true });
      expect(manager.isActivated('rev-cap')).toBe(false);
      const afterRevoke = manager.list()[0]!;
      expect(afterRevoke.trustState).toBe('revoked');
      expect(afterRevoke.revocationReason).toBe('存在安全漏洞');

      await expect(manager.setEnabled('rev-cap', true)).rejects.toThrow(/安全吊销/);
      await expect(manager.invoke('rev-cap', 'hello')).rejects.toThrow(/安全吊销/);
      expect(manager.listRevocations()).toHaveLength(1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('6 类 configSchema：secret 仅进 credentialPort、directory 拒绝系统与 storageDir 路径、其余类型严格校验', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pm-cfg-'));
    try {
      const globalRoot = path.join(tmpRoot, 'global');
      const dataRoot = path.join(tmpRoot, 'plugin-data');
      const storageDir = path.join(tmpRoot, 'app-storage');
      const baseDataDir = path.join(tmpRoot, 'app-base');
      const vaultDir = path.join(tmpRoot, 'vault');
      const safeExportDir = path.join(tmpRoot, 'safe-export');
      fs.mkdirSync(safeExportDir, { recursive: true });

      writePluginDir(globalRoot, 'cfg-bundle', {
        id: 'cfg-bundle',
        name: '配置组合包',
        version: '1.0.0',
        kind: 'bundle',
        description: '验证 6 类配置',
        configSchema: [
          { key: 'endpoint', type: 'string', label: '端点', defaultValue: 'https://example.com' },
          { key: 'enabledFeature', type: 'boolean', label: '启用开关', defaultValue: true },
          { key: 'retries', type: 'number', label: '重试次数', defaultValue: 3 },
          {
            key: 'mode',
            type: 'select',
            label: '模式',
            options: [
              { value: 'fast', label: '快速' },
              { value: 'accurate', label: '精确' },
            ],
            defaultValue: 'fast',
          },
          { key: 'exportDir', type: 'directory', label: '导出目录' },
          { key: 'apiToken', type: 'secret', label: 'API 密钥' },
        ],
      });

      const creds = createMemoryCredentialPort();
      const manager = new PluginManager({
        pluginsDirs: [globalRoot],
        pluginDataRoot: dataRoot,
        appVersion: '0.1.0',
        readEnabled: () => undefined,
        writeEnabled: () => undefined,
        credentialPort: creds,
        storageDir,
        baseDataDir,
        pathPolicy: { storageDir, vaultPaths: [vaultDir] },
      });
      manager.scanAndLoadSync();

      // 默认值读取
      const initial = manager.getPluginConfig('cfg-bundle');
      expect(initial.values).toEqual({
        endpoint: 'https://example.com',
        enabledFeature: true,
        retries: 3,
        mode: 'fast',
      });
      expect(initial.secretKeysSet).toEqual([]);

      // 拒绝非法值
      expect(() => manager.savePluginConfig('cfg-bundle', { retries: 'NaN' })).toThrow(/数字/);
      expect(() => manager.savePluginConfig('cfg-bundle', { enabledFeature: 'yes' })).toThrow(/布尔值/);
      expect(() => manager.savePluginConfig('cfg-bundle', { mode: 'invalid' })).toThrow(/选项范围/);
      expect(() => manager.savePluginConfig('cfg-bundle', { exportDir: storageDir })).toThrow(/storageDir/);
      expect(() => manager.savePluginConfig('cfg-bundle', { exportDir: vaultDir })).toThrow(/受保护路径/);
      const rootDir = path.parse(tmpRoot).root;
      expect(() => manager.savePluginConfig('cfg-bundle', { exportDir: rootDir })).toThrow(/根目录/);

      // 合法保存：secret 只进 credentialPort，绝不进 config.json
      const saved = manager.savePluginConfig('cfg-bundle', {
        endpoint: 'https://api.test',
        enabledFeature: false,
        retries: 5,
        mode: 'accurate',
        exportDir: safeExportDir,
        apiToken: 'super-secret-value-123',
      });
      expect(saved.secretKeysSet).toEqual(['apiToken']);
      expect(saved.values.apiToken).toBeUndefined();
      expect(creds.store.get('plugin:cfg-bundle:apiToken')).toBe('super-secret-value-123');

      const rawConfigText = fs.readFileSync(
        path.join(dataRoot, 'cfg-bundle', 'config.json'),
        'utf8',
      );
      expect(rawConfigText).not.toContain('super-secret-value-123');
      expect(rawConfigText).not.toContain('apiToken');
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('bundle 组合包无 entry 正常激活并列出 activeBundles/uiSlots；带 entry 的 bundle 被拒', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pm-bundle-'));
    try {
      const globalRoot = path.join(tmpRoot, 'global');
      writePluginDir(globalRoot, 'good-bundle', {
        id: 'good-bundle',
        name: '好组合包',
        version: '1.0.0',
        kind: 'bundle',
        description: '纯声明组合包',
        provides: { skillsDir: 'skills' },
        uiSlots: [
          {
            slot: 'settings.page',
            id: 'cfg',
            title: '配置',
            uiKind: 'config-form',
          },
        ],
      });
      writePluginDir(globalRoot, 'bad-bundle', {
        id: 'bad-bundle',
        name: '坏组合包',
        version: '1.0.0',
        kind: 'bundle',
        entry: 'index.mjs',
        description: 'bundle 不允许带 entry',
        provides: { skillsDir: 'skills' },
      });

      const manager = new PluginManager({
        pluginsDirs: [globalRoot],
        appVersion: '0.1.0',
        readEnabled: () => false,
        writeEnabled: () => undefined,
      });
      manager.scanAndLoadSync();

      const bad = manager.list().find((p) => p.manifest.id === 'bad-bundle');
      expect(bad?.loadError).toContain('禁止包含入口脚本 entry');

      const goodSummary = await manager.setEnabled('good-bundle', true);
      expect(goodSummary.enabled).toBe(true);
      expect(goodSummary.trustState).toBe('not-required');
      expect(manager.listActiveBundles()).toHaveLength(1);
      expect(manager.listUiSlots('settings.page')).toHaveLength(1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('computePluginContentSha256 零豁免覆盖 .git、node_modules 与 data 全量内容（P0-02/S02）', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-pm-hash-'));
    try {
      const dir = writePluginDir(
        tmpRoot,
        'hash-test',
        { id: 'hash-test', name: 'Hash', version: '1.0.0', kind: 'bundle', description: 'd', slots: ['settings.page'] },
        {
          'skills/a.md': 'hello',
          'node_modules/pkg/index.js': 'v1',
          'data/cache.json': '{"a":1}',
          '.git/HEAD': 'ref: refs/heads/main',
        },
      );
      const h1 = computePluginContentSha256(dir);

      // S02: .git 同样纳入哈希，杜绝藏匿载荷绕过信任校验
      fs.writeFileSync(path.join(dir, '.git/HEAD'), 'changed', 'utf8');
      const hGit = computePluginContentSha256(dir);
      expect(hGit).not.toBe(h1);

      // 修改 node_modules 或 data 立即改变哈希
      fs.writeFileSync(path.join(dir, 'node_modules/pkg/index.js'), 'v2', 'utf8');
      const h2 = computePluginContentSha256(dir);
      expect(h2).not.toBe(hGit);

      fs.writeFileSync(path.join(dir, 'data/cache.json'), '{"a":2}', 'utf8');
      const h3 = computePluginContentSha256(dir);
      expect(h3).not.toBe(h2);

      // 修改正文立即改变哈希
      fs.writeFileSync(path.join(dir, 'skills/a.md'), 'hello!', 'utf8');
      expect(computePluginContentSha256(dir)).not.toBe(h3);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('插件卡片图标白名单（manifest 顶层 icon）', () => {
  const base = {
    schemaVersion: 1, id: 'icon-demo', name: '图标示例', version: '1.0.0',
    kind: 'bundle', description: '图标白名单验证', slots: ['settings.page'],
  };

  it('接受白名单名称并归一化大小写与空白', () => {
    for (const icon of ['puzzle', 'smile', 'mic', 'sparkles', 'box', 'palette']) {
      const verdict = validatePluginManifest({ ...base, icon });
      expect(verdict.ok).toBe(true);
      if (verdict.ok) expect(verdict.manifest.icon).toBe(icon);
    }
    const normalized = validatePluginManifest({
      ...base,
      icon: '  SMILE  ',
      uiSlots: [{ slot: 'settings.page', id: 'preview', title: '预览', uiKind: 'key-value-panel', icon: 'sparkles' }],
    });
    expect(normalized.ok).toBe(true);
    if (normalized.ok) {
      expect(normalized.manifest.icon).toBe('smile');
      expect(normalized.manifest.uiSlots?.[0]?.icon).toBe('sparkles');
    }
  });

  it('拒绝路径、URL、data 与未知名称，且不进入返回值', () => {
    // 安全边界：未信任插件不能借图标读本地文件或发起网络请求。
    for (const icon of ['../../secret.png', 'C:/Windows/win.ini', 'https://evil.example/x.png',
      'data:image/png;base64,AAAA', 'javascript:alert(1)', 'not-an-icon', '', 42,
      null, ['mic'], { name: 'mic' }, 'ｍｉｃ', 'mi\u200bc', 'mic'.repeat(1024)]) {
      const verdict = validatePluginManifest({ ...base, icon });
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.reason).toContain('icon 仅支持内置名称');
    }
    const absent = validatePluginManifest(base);
    expect(absent.ok).toBe(true);
    if (absent.ok) expect(absent.manifest.icon).toBeUndefined();
  });

  it('两个内置插件 manifest 都带合法图标且仍通过完整校验', () => {
    for (const [id, icon] of [['sticker-pack', 'smile'], ['voice-input', 'mic']] as const) {
      const raw = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'plugins', id, 'manifest.json'), 'utf8'));
      const verdict = validatePluginManifest(raw);
      expect(verdict.ok).toBe(true);
      if (verdict.ok) expect(verdict.manifest.icon).toBe(icon);
    }
  });

  it('本地市场检查包内图标，官方目录与已安装版本各读自己的声明', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-plugin-icons-'));
    try {
      const installedRoot = path.join(root, 'installed');
      const officialRoot = path.join(root, 'official');
      const marketRoot = path.join(root, 'market');
      const badId = 'invalid-icon';
      writePluginDir(installedRoot, base.id, { ...base, icon: 'box' });
      writePluginDir(officialRoot, base.id, { ...base, version: '2.0.0', icon: 'mic' });
      fs.mkdirSync(marketRoot);
      fs.writeFileSync(path.join(marketRoot, 'index.json'), JSON.stringify({
        schemaVersion: 1,
        packages: [
          { id: base.id, version: '3.0.0', file: 'valid.jsllpack', icon: 'palette' },
          { id: badId, version: '1.0.0', file: 'invalid.jsllpack' },
        ],
      }));
      const writePack = (file: string, manifest: Record<string, unknown>) => {
        fs.writeFileSync(path.join(marketRoot, file), encodeZip([
          { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
        ]));
      };
      writePack('valid.jsllpack', { ...base, version: '3.0.0', icon: ' SMILE ' });
      writePack('invalid.jsllpack', { ...base, id: badId, icon: 'not-an-icon' });

      const pluginHost = new PluginManager({
        pluginsDirs: [installedRoot],
        appVersion: '1.0.0',
        readEnabled: () => undefined,
        writeEnabled: () => undefined,
      });
      pluginHost.scanAndLoadSync();
      expect(pluginHost.list()).toEqual([expect.objectContaining({
        manifest: expect.objectContaining({ id: base.id, icon: 'box' }), loadError: null,
      })]);
      const official = new OfficialPluginCatalogService({ officialPluginsDir: officialRoot, pluginHost });
      expect(official.listCatalog()).toMatchObject([
        { id: base.id, icon: 'mic', installConflict: true, installed: false, installedVersion: null, updateAvailable: false },
      ]);

      const market = new LocalMarketplaceService({
        pluginHost,
        signingStore: new PluginSigningStore({ baseDataDir: root }),
        readState: (key) => key === PLUGIN_MARKET_SOURCES_STATE_KEY
          ? [{ id: 'market-icons', name: '本地测试源', dirPath: marketRoot }]
          : undefined,
      });
      for (const overview of [market.listOverview(), market.listOverview()]) {
        expect(overview.items).toMatchObject([
          { id: base.id, icon: 'smile', installedVersion: '1.0.0', updateAvailable: true },
        ]);
        expect(overview.errors).toEqual([expect.objectContaining({
          message: expect.stringMatching(/invalid-icon.*icon 仅支持内置名称/),
        })]);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
