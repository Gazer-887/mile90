import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LocalMarketplaceService,
  PLUGIN_MARKET_REVOCATIONS_BY_SOURCE_STATE_KEY,
  PLUGIN_MARKET_REVOCATIONS_STATE_KEY,
  PLUGIN_MARKET_SOURCES_STATE_KEY,
  PluginManager,
  PluginSigningStore,
  PluginTrustStore,
  exportJsllPack,
  inspectJsllPack,
  installJsllPack,
} from '../../src/core/plugins/index.js';

function createTempPluginDir(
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

describe('M6-6C LocalMarketplaceService 本地插件市场测试', () => {
  it('校验 index.json、拒绝受保护目录与路径穿越，并准确计算可升级状态', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-market-'));
    try {
      const globalDir = path.join(tmp, 'global-plugins');
      const storageDir = path.join(tmp, 'storage');
      fs.mkdirSync(globalDir, { recursive: true });
      fs.mkdirSync(storageDir, { recursive: true });

      const state = new Map<string, unknown>();
      const enabled = new Map<string, boolean>();
      let marketRef: LocalMarketplaceService | null = null;

      const pluginHost = new PluginManager({
        pluginsDirs: [globalDir],
        appVersion: '1.0.0',
        readEnabled: (id) => enabled.get(id),
        writeEnabled: (id, val) => {
          enabled.set(id, val);
        },
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
        extraRevocations: () => marketRef?.collectAllRevocations() ?? [],
      });

      const signingStore = new PluginSigningStore({
        baseDataDir: tmp,
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
      });
      await signingStore.generateKeypair();

      const market = new LocalMarketplaceService({
        pluginHost,
        signingStore,
        pathPolicy: { storageDir },
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
      });
      marketRef = market;

      // 拒绝受保护目录
      fs.writeFileSync(
        path.join(storageDir, 'index.json'),
        JSON.stringify({ schemaVersion: 1, packages: [] }),
        'utf8',
      );
      await expect(market.addSource({ dirPath: storageDir })).rejects.toThrow(/受保护目录/);

      // 准备合法本地市场源，含 1 个绿标 v2.0.0 包与 1 个越界文件路径包
      const marketDir = path.join(tmp, 'my-market');
      fs.mkdirSync(path.join(marketDir, 'packs'), { recursive: true });

      const v1Dir = createTempPluginDir(
        path.join(tmp, 'src-v1'),
        'mkt-bundle',
        {
          schemaVersion: 1,
          id: 'mkt-bundle',
          name: '市场组合包',
          version: '1.0.0',
          kind: 'bundle',
          description: 'v1',
          provides: { skillsDir: 'skills' },
        },
        { 'skills/s1/SKILL.md': '# v1' },
      );
      const v1Pack = path.join(tmp, 'v1.jsllpack');
      await exportJsllPack({ pluginDir: v1Dir, outputPath: v1Pack });
      const v1Insp = inspectJsllPack({ packPath: v1Pack, pluginHost, signingStore });
      await installJsllPack({ packPath: v1Pack, previewToken: v1Insp.previewToken!, pluginHost, signingStore });

      const v2Dir = createTempPluginDir(
        path.join(tmp, 'src-v2'),
        'mkt-bundle',
        {
          schemaVersion: 1,
          id: 'mkt-bundle',
          name: '市场组合包',
          version: '2.0.0',
          kind: 'bundle',
          description: 'v2',
          provides: { skillsDir: 'skills' },
        },
        { 'skills/s1/SKILL.md': '# v2' },
      );
      const v2Pack = path.join(marketDir, 'packs', 'mkt-bundle-2.0.0.jsllpack');
      const v2Exp = await exportJsllPack({
        pluginDir: v2Dir,
        outputPath: v2Pack,
        sign: true,
        signingStore,
      });

      fs.writeFileSync(
        path.join(marketDir, 'index.json'),
        JSON.stringify(
          {
            schemaVersion: 1,
            name: '团队内部市场',
            packages: [
              {
                id: 'mkt-bundle',
                name: '市场组合包',
                version: '2.0.0',
                kind: 'bundle',
                description: 'v2',
                file: 'packs/mkt-bundle-2.0.0.jsllpack',
                sha256: v2Exp.sha256,
              },
              {
                id: 'evil-escape',
                version: '1.0.0',
                file: '../v1.jsllpack',
              },
            ],
          },
          null,
          2,
        ),
        'utf8',
      );

      const added = await market.addSource({ dirPath: marketDir });
      expect(added.name).toBe('团队内部市场');

      const overview = market.listOverview();
      expect(overview.sources).toHaveLength(1);
      expect(overview.items).toHaveLength(1);
      expect(overview.items[0]!.trustTier).toBe('green');
      expect(overview.items[0]!.installedVersion).toBe('1.0.0');
      expect(overview.items[0]!.updateAvailable).toBe(true);
      expect(overview.errors.some((e) => e.message.includes('文件路径不安全'))).toBe(true);

      const removed = await market.removeSource(added.id);
      expect(removed.removed).toBe(true);
      expect(market.listOverview().sources).toHaveLength(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('添加含吊销记录的市场源时，立即联动停用已激活插件', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-market-revoke-'));
    try {
      const globalDir = path.join(tmp, 'global-plugins');
      fs.mkdirSync(globalDir, { recursive: true });

      const state = new Map<string, unknown>();
      const enabled = new Map<string, boolean>();
      let marketRef: LocalMarketplaceService | null = null;

      const pluginHost = new PluginManager({
        pluginsDirs: [globalDir],
        appVersion: '1.0.0',
        readEnabled: (id) => enabled.get(id),
        writeEnabled: (id, val) => {
          enabled.set(id, val);
        },
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
        extraRevocations: () => marketRef?.collectAllRevocations() ?? [],
      });

      const signingStore = new PluginSigningStore({
        baseDataDir: tmp,
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
      });
      const market = new LocalMarketplaceService({
        pluginHost,
        signingStore,
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
      });
      marketRef = market;

      const srcDir = createTempPluginDir(
        path.join(tmp, 'src'),
        'bad-plug',
        {
          schemaVersion: 1,
          id: 'bad-plug',
          name: '待吊销插件',
          version: '1.0.0',
          kind: 'bundle',
          description: 'test',
          provides: { rulesDir: 'rules' },
        },
        { 'rules/r1.md': '# rule' },
      );
      const packPath = path.join(tmp, 'bad.jsllpack');
      const exp = await exportJsllPack({ pluginDir: srcDir, outputPath: packPath });

      const badInsp = inspectJsllPack({ packPath, pluginHost, signingStore });
      const installed = await installJsllPack({
        packPath,
        previewToken: badInsp.previewToken!,
        pluginHost,
        signingStore,
        enableAfterInstall: true,
      });
      expect(installed.plugin.enabled).toBe(true);

      const marketDir = path.join(tmp, 'revocation-market');
      fs.mkdirSync(marketDir, { recursive: true });
      fs.writeFileSync(
        path.join(marketDir, 'index.json'),
        JSON.stringify({
          schemaVersion: 1,
          name: '安全吊销源',
          packages: [],
          revoked: [
            {
              pluginId: 'bad-plug',
              sha256: exp.sha256,
              reason: '上游恶意行为',
              revokedAt: '2026-11-25T00:00:00Z',
            },
          ],
        }),
        'utf8',
      );

      await market.addSource({ dirPath: marketDir });
      const after = pluginHost.list().find((p) => p.manifest.id === 'bad-plug');
      expect(after?.enabled).toBe(false);
      expect(after?.trustState).toBe('revoked');
      expect(after?.revocationReason).toBe('上游恶意行为');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('S15: 逐源同步与删源清空旧版扁平吊销键，解除吊销或移除源后绝不残留误吊销', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-market-s15-'));
    try {
      const globalDir = path.join(tmp, 'global-plugins');
      fs.mkdirSync(globalDir, { recursive: true });

      const state = new Map<string, unknown>();
      const enabled = new Map<string, boolean>();
      let marketRef: LocalMarketplaceService | null = null;

      const pluginHost = new PluginManager({
        pluginsDirs: [globalDir],
        appVersion: '1.0.0',
        readEnabled: (id) => enabled.get(id),
        writeEnabled: (id, val) => {
          enabled.set(id, val);
        },
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
        extraRevocations: () => marketRef?.collectAllRevocations() ?? [],
      });
      const signingStore = new PluginSigningStore({
        baseDataDir: tmp,
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
      });
      const market = new LocalMarketplaceService({
        pluginHost,
        signingStore,
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
      });
      marketRef = market;

      const srcDir = createTempPluginDir(
        path.join(tmp, 'src'),
        'legacy-revoke-plug',
        {
          schemaVersion: 1,
          id: 'legacy-revoke-plug',
          name: 'Legacy Revoke Test',
          version: '1.0.0',
          kind: 'bundle',
          description: 'test',
          provides: { rulesDir: 'rules' },
        },
        { 'rules/r1.md': '# rule' },
      );
      const packPath = path.join(tmp, 'legacy.jsllpack');
      const exp = await exportJsllPack({ pluginDir: srcDir, outputPath: packPath });

      // 预置旧版扁平吊销键记录
      state.set(PLUGIN_MARKET_REVOCATIONS_STATE_KEY, [
        {
          pluginId: 'legacy-revoke-plug',
          sha256: exp.sha256,
          reason: 'legacy flat entry',
          revokedAt: '2026-11-20T00:00:00Z',
        },
      ]);

      // 先走独立 PluginTrustStore 验证未全源同步时不清空旧扁平键，全源收敛后再清空
      const store = new PluginTrustStore({
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
      });
      expect(store.isRevoked('legacy-revoke-plug', exp.sha256)).toBe(true);
      store.syncMarketplaceSourceRevocations('s-manual', [
        {
          pluginId: 'legacy-revoke-plug',
          sha256: exp.sha256,
          reason: 'by source',
          revokedAt: '2026-11-25T00:00:00Z',
        },
      ]);
      // s-offline 尚未入 bySource，不可清空旧扁平键，且读合并仍同时覆盖旧扁平键与 bySource
      expect(store.finalizeLegacyMarketplaceRevocationsIfAllSynced(['s-manual', 's-offline'])).toBe(
        false,
      );
      expect(
        (state.get(PLUGIN_MARKET_REVOCATIONS_STATE_KEY) as Array<unknown> | undefined)?.length,
      ).toBe(1);
      // 仅含已同步源时才收敛清空旧扁平键
      expect(store.finalizeLegacyMarketplaceRevocationsIfAllSynced(['s-manual'])).toBe(true);
      expect(state.get(PLUGIN_MARKET_REVOCATIONS_STATE_KEY)).toEqual([]);
      expect(state.get(PLUGIN_MARKET_REVOCATIONS_BY_SOURCE_STATE_KEY)).toBeTruthy();
      store.removeMarketplaceSourceRevocations('s-manual');
      expect(store.finalizeLegacyMarketplaceRevocationsIfAllSynced([])).toBe(true);
      expect(state.get(PLUGIN_MARKET_REVOCATIONS_STATE_KEY)).toEqual([]);
      expect(store.isRevoked('legacy-revoke-plug', exp.sha256)).toBe(false);

      // 再次预置旧扁平键，验证通过 LocalMarketplaceService 装插件 -> 加含吊销源 -> 删源后彻底恢复
      const insp = inspectJsllPack({ packPath, pluginHost, signingStore });
      await installJsllPack({
        packPath,
        previewToken: insp.previewToken!,
        pluginHost,
        signingStore,
        enableAfterInstall: false,
      });

      state.set(PLUGIN_MARKET_REVOCATIONS_STATE_KEY, [
        {
          pluginId: 'legacy-revoke-plug',
          sha256: exp.sha256,
          reason: 'stale flat revocation',
          revokedAt: '2026-11-20T00:00:00Z',
        },
      ]);
      const marketDir = path.join(tmp, 'mkt');
      fs.mkdirSync(marketDir, { recursive: true });
      fs.writeFileSync(
        path.join(marketDir, 'index.json'),
        JSON.stringify({
          schemaVersion: 1,
          name: 'Source A',
          packages: [],
          revoked: [
            {
              pluginId: 'legacy-revoke-plug',
              sha256: exp.sha256,
              reason: 'source revocation',
              revokedAt: '2026-11-25T00:00:00Z',
            },
          ],
        }),
        'utf8',
      );

      const added = await market.addSource({ dirPath: marketDir });
      expect(state.get(PLUGIN_MARKET_REVOCATIONS_STATE_KEY)).toEqual([]);
      expect(pluginHost.list().find((p) => p.manifest.id === 'legacy-revoke-plug')?.trustState).toBe(
        'revoked',
      );

      // 删源后旧扁平记录已清零，不再幽灵误吊销
      await market.removeSource(added.id);
      pluginHost.scanAndLoadSync();
      const restored = pluginHost.list().find((p) => p.manifest.id === 'legacy-revoke-plug');
      expect(state.get(PLUGIN_MARKET_REVOCATIONS_STATE_KEY)).toEqual([]);
      expect(restored?.trustState).toBe('not-required');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('S15: 存在离线源尚未迁移入 bySource 时绝不清空旧版扁平吊销表，恢复全源同步或删掉离线源后才收敛清空', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-market-s15-offline-'));
    try {
      const globalDir = path.join(tmp, 'global-plugins');
      fs.mkdirSync(globalDir, { recursive: true });

      const state = new Map<string, unknown>();
      const enabled = new Map<string, boolean>();
      let marketRef: LocalMarketplaceService | null = null;

      const pluginHost = new PluginManager({
        pluginsDirs: [globalDir],
        appVersion: '1.0.0',
        readEnabled: (id) => enabled.get(id),
        writeEnabled: (id, val) => {
          enabled.set(id, val);
        },
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
        extraRevocations: () => marketRef?.collectAllRevocations() ?? [],
      });
      const signingStore = new PluginSigningStore({
        baseDataDir: tmp,
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
      });
      const market = new LocalMarketplaceService({
        pluginHost,
        signingStore,
        readState: (k) => state.get(k),
        writeState: (k, v) => {
          state.set(k, v);
        },
      });
      marketRef = market;

      const srcDir = createTempPluginDir(
        path.join(tmp, 'src'),
        'offline-revoked-plug',
        {
          schemaVersion: 1,
          id: 'offline-revoked-plug',
          name: 'Offline Revoked Plug',
          version: '1.0.0',
          kind: 'bundle',
          description: 'test',
          provides: { rulesDir: 'rules' },
        },
        { 'rules/r1.md': '# rule' },
      );
      const packPath = path.join(tmp, 'offline-revoked.jsllpack');
      const exp = await exportJsllPack({ pluginDir: srcDir, outputPath: packPath });
      const insp = inspectJsllPack({ packPath, pluginHost, signingStore });
      await installJsllPack({
        packPath,
        previewToken: insp.previewToken!,
        pluginHost,
        signingStore,
        enableAfterInstall: false,
      });

      const sourceADir = path.join(tmp, 'source-a');
      const sourceBDir = path.join(tmp, 'source-b');
      fs.mkdirSync(sourceADir, { recursive: true });
      fs.mkdirSync(sourceBDir, { recursive: true });
      fs.writeFileSync(
        path.join(sourceADir, 'index.json'),
        JSON.stringify({ schemaVersion: 1, name: 'Source A', packages: [], revoked: [] }),
        'utf8',
      );
      // 源 B 初始处于离线/损坏状态，尚未同步进 bySource
      fs.writeFileSync(path.join(sourceBDir, 'index.json'), '{broken-json', 'utf8');

      state.set(PLUGIN_MARKET_SOURCES_STATE_KEY, [
        { id: 'mkt_a', name: 'Source A', dirPath: sourceADir, addedAt: '2026-11-20T00:00:00Z' },
        { id: 'mkt_b', name: 'Source B', dirPath: sourceBDir, addedAt: '2026-11-20T00:00:00Z' },
      ]);
      // 预置升级前的旧版扁平吊销记录（来自尚处离线的源 B）
      state.set(PLUGIN_MARKET_REVOCATIONS_STATE_KEY, [
        {
          pluginId: 'offline-revoked-plug',
          sha256: exp.sha256,
          reason: 'legacy revocation from offline source B',
          revokedAt: '2026-11-20T00:00:00Z',
        },
      ]);

      // 1. 仅源 A 在线同步成功，源 B 离线失败：旧扁平吊销表绝不可清空，且插件保持被吊销不可启用
      const ov1 = market.listOverview();
      expect(ov1.errors).toHaveLength(1);
      expect(ov1.errors[0]?.sourceId).toBe('mkt_b');
      expect(
        (state.get(PLUGIN_MARKET_REVOCATIONS_STATE_KEY) as Array<unknown> | undefined)?.length,
      ).toBe(1);
      const bySource1 = state.get(PLUGIN_MARKET_REVOCATIONS_BY_SOURCE_STATE_KEY) as Record<
        string,
        unknown[]
      >;
      expect(Object.keys(bySource1)).toEqual(['mkt_a']);

      pluginHost.scanAndLoadSync();
      expect(
        pluginHost.list().find((p) => p.manifest.id === 'offline-revoked-plug')?.trustState,
      ).toBe('revoked');
      await expect(pluginHost.setEnabled('offline-revoked-plug', true)).rejects.toThrow(/安全吊销/);

      // 2. 恢复源 B（假定源 B 仍吊销该插件 → 全部源入 bySource 后旧扁平键清空，新表继续吊销）
      fs.writeFileSync(
        path.join(sourceBDir, 'index.json'),
        JSON.stringify({
          schemaVersion: 1,
          name: 'Source B',
          packages: [],
          revoked: [
            {
              pluginId: 'offline-revoked-plug',
              sha256: exp.sha256,
              reason: 'revoked in B',
              revokedAt: '2026-11-25T00:00:00Z',
            },
          ],
        }),
        'utf8',
      );
      const ov2 = market.listOverview();
      expect(ov2.errors).toEqual([]);
      expect(state.get(PLUGIN_MARKET_REVOCATIONS_STATE_KEY)).toEqual([]);
      pluginHost.scanAndLoadSync();
      expect(
        pluginHost.list().find((p) => p.manifest.id === 'offline-revoked-plug')?.trustState,
      ).toBe('revoked');

      // 3. 源 B 解除吊销并刷新后，由于旧扁平键已被安全收敛清空，插件恢复可启用
      fs.writeFileSync(
        path.join(sourceBDir, 'index.json'),
        JSON.stringify({ schemaVersion: 1, name: 'Source B', packages: [], revoked: [] }),
        'utf8',
      );
      const ov3 = market.listOverview();
      expect(ov3.errors).toEqual([]);
      expect(state.get(PLUGIN_MARKET_REVOCATIONS_STATE_KEY)).toEqual([]);
      pluginHost.scanAndLoadSync();
      const enabledRes = await pluginHost.setEnabled('offline-revoked-plug', true);
      expect(enabledRes.enabled).toBe(true);
      await pluginHost.setEnabled('offline-revoked-plug', false);

      // 4. 再测移除未同步离线源场景：新加未入 bySource 的离线源 C + 预置旧扁平吊销 → 移除源 C 后收敛清空
      const sourceCDir = path.join(tmp, 'source-c-missing');
      state.set(PLUGIN_MARKET_SOURCES_STATE_KEY, [
        { id: 'mkt_a', name: 'Source A', dirPath: sourceADir, addedAt: '2026-11-20T00:00:00Z' },
        { id: 'mkt_b', name: 'Source B', dirPath: sourceBDir, addedAt: '2026-11-20T00:00:00Z' },
        { id: 'mkt_c', name: 'Source C', dirPath: sourceCDir, addedAt: '2026-11-20T00:00:00Z' },
      ]);
      state.set(PLUGIN_MARKET_REVOCATIONS_STATE_KEY, [
        {
          pluginId: 'offline-revoked-plug',
          sha256: exp.sha256,
          reason: 'legacy revocation before C removed',
          revokedAt: '2026-11-20T00:00:00Z',
        },
      ]);
      market.listOverview();
      expect(
        (state.get(PLUGIN_MARKET_REVOCATIONS_STATE_KEY) as Array<unknown> | undefined)?.length,
      ).toBe(1);
      await market.removeSource('mkt_c');
      expect(state.get(PLUGIN_MARKET_REVOCATIONS_STATE_KEY)).toEqual([]);
      expect(
        pluginHost.list().find((p) => p.manifest.id === 'offline-revoked-plug')?.trustState,
      ).toBe('not-required');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
