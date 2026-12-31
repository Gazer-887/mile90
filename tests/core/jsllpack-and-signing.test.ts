import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_PREVIEW_SNAPSHOT_TOTAL_BYTES,
  PluginManager,
  PluginSigningStore,
  clearPreviewSnapshotsForTest,
  computeKeyId,
  computePluginContentSha256,
  exportJsllPack,
  generateEd25519Keypair,
  getPreviewSnapshotStatsForTest,
  inspectJsllPack,
  inspectJsllPackMetadata,
  installJsllPack,
  signContentSha256,
  uninstallUserPlugin,
  verifySignatureDocument,
} from '../../src/core/plugins/index.js';
import { HookEngine } from '../../src/core/hooks/hook-engine.js';
import { McpClientManager } from '../../src/core/mcp/client-manager.js';
import { encodeZip, parseZip } from '../../src/core/zip-codec.js';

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

function createTestHost(baseRoot: string) {
  const builtinDir = path.join(baseRoot, 'builtin-plugins');
  const globalDir = path.join(baseRoot, 'global-plugins');
  const pluginDataRoot = path.join(baseRoot, 'plugin-data');
  const workspaceRoot = path.join(baseRoot, 'workspace');
  fs.mkdirSync(builtinDir, { recursive: true });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(pluginDataRoot, { recursive: true });
  fs.mkdirSync(workspaceRoot, { recursive: true });

  const state = new Map<string, unknown>();
  const enabled = new Map<string, boolean>();
  const secrets = new Map<string, string>();

  const pluginHost = new PluginManager({
    pluginsDirs: [globalDir],
    builtinPluginsDir: builtinDir,
    pluginDataRoot,
    appVersion: '1.0.0',
    readEnabled: (id) => enabled.get(id),
    writeEnabled: (id, val) => {
      enabled.set(id, val);
    },
    readState: (k) => state.get(k),
    writeState: (k, v) => {
      state.set(k, v);
    },
    credentialPort: {
      hasSecret: (k) => secrets.has(k),
      setSecret: (k, v) => {
        secrets.set(k, v);
      },
      deleteSecret: (k) => {
        secrets.delete(k);
      },
    },
    requireCapabilityTrust: true,
  });

  const signingStore = new PluginSigningStore({
    baseDataDir: baseRoot,
    readState: (k) => state.get(k),
    writeState: (k, v) => {
      state.set(k, v);
    },
  });

  return {
    builtinDir,
    globalDir,
    pluginDataRoot,
    workspaceRoot,
    state,
    enabled,
    secrets,
    pluginHost,
    signingStore,
  };
}

describe('M6-6C jsllpack 打包、Ed25519 签名与生命周期', () => {
  it('Ed25519 签名生成、验签与 1 字节篡改检测', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-sign-'));
    try {
      const { publicKeyPem, privateKeyPem } = generateEd25519Keypair();
      const keyId = computeKeyId(publicKeyPem);
      expect(keyId).toMatch(/^[0-9a-f]{16}$/);

      const sha = 'a'.repeat(64);
      const doc = signContentSha256(sha, privateKeyPem, publicKeyPem);
      expect(doc.keyId).toBe(keyId);
      expect(doc.algorithm).toBe('Ed25519');

      const validRes = verifySignatureDocument(doc, sha, [
        { keyId, publicKeyPem, label: 'self', addedAt: '2026-01-01T00:00:00Z' },
      ]);
      expect(validRes.valid).toBe(true);
      expect(validRes.trustedSigner).toBe(true);

      const tamperedSha = `${'b'}${sha.slice(1)}`;
      const badHashRes = verifySignatureDocument(doc, tamperedSha, []);
      expect(badHashRes.valid).toBe(false);

      const tamperedSigDoc = {
        ...doc,
        signatureBase64: `${doc.signatureBase64.slice(0, -4)}AAAA`,
      };
      const badSigRes = verifySignatureDocument(tamperedSigDoc, sha, []);
      expect(badSigRes.valid).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('导出自动剥离敏感文件并脱敏文本密钥与宿主路径，且签名后自洽通过验签', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-export-redact-'));
    try {
      const env = createTestHost(tmp);
      const status = await env.signingStore.generateKeypair();
      expect(status.hasKeypair).toBe(true);
      expect(status.trustedSigners.some((s) => s.isLocalSelf)).toBe(true);

      const srcDir = createTempPluginDir(
        path.join(tmp, 'src'),
        'demo-redact',
        {
          schemaVersion: 1,
          id: 'demo-redact',
          name: '脱敏测试包',
          version: '1.0.0',
          kind: 'bundle',
          description: '验证导出脱敏',
          provides: { skillsDir: 'skills' },
        },
        {
          'skills/hello/SKILL.md': [
            'apiKey=sk-secret1234567890',
            'gh=ghp_1234567890abcdef1234',
            'aws=AKIAIOSFODNN7EXAMPLE',
            'auth=Bearer my-secret-token-value',
            'win=C:\\Users\\Alice\\projects\\foo',
            'mac=/Users/bob/work/bar',
            'lin=/home/carol/dev/baz',
          ].join('\n'),
          'config.json': '{"secret":"should-not-export"}',
          '.env': 'SECRET=123',
          'private.key': 'PRIVATE',
          'cert.pem': 'CERT',
          'data/state.json': '{"local":true}',
          'node_modules/pkg/index.js': 'module.exports = 1;',
          '.git/HEAD': 'ref: refs/heads/main',
        },
      );

      const outPack = path.join(tmp, 'out', 'demo-redact.jsllpack');
      const exported = await exportJsllPack({
        pluginDir: srcDir,
        outputPath: outPack,
        sign: true,
        signingStore: env.signingStore,
      });

      expect(exported.signed).toBe(true);
      expect(exported.signerKeyId).toBe(status.keyId);
      expect(exported.redactedItems.length).toBeGreaterThan(0);

      const entries = parseZip(fs.readFileSync(outPack));
      const names = entries.map((e) => e.name);
      expect(names).toContain('manifest.json');
      expect(names).toContain('signature.json');
      expect(names).toContain('skills/hello/SKILL.md');
      expect(names).not.toContain('config.json');
      expect(names).not.toContain('.env');
      expect(names).not.toContain('private.key');
      expect(names).not.toContain('cert.pem');
      expect(names.some((n) => n.startsWith('data/'))).toBe(false);
      expect(names.some((n) => n.startsWith('node_modules/'))).toBe(false);
      expect(names.some((n) => n.startsWith('.git/'))).toBe(false);

      const skillText = entries.find((e) => e.name === 'skills/hello/SKILL.md')!.extractBytes().toString('utf8');
      expect(skillText).not.toContain('sk-secret1234567890');
      expect(skillText).not.toContain('ghp_1234567890abcdef1234');
      expect(skillText).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(skillText).not.toContain('my-secret-token-value');
      expect(skillText).not.toContain('Alice');
      expect(skillText).not.toContain('bob');
      expect(skillText).not.toContain('carol');
      expect(skillText).toContain('<REDACTED>');
      expect(skillText).toContain('<USER_HOME>');

      const inspected = inspectJsllPack({
        packPath: outPack,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      expect(inspected.trustTier).toBe('green');
      expect(inspected.signature.valid).toBe(true);
      expect(inspected.signature.trustedSigner).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('绿标安装落盘跳过 signature.json 使目录哈希一致，1 字节篡改包硬拒不落盘', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-install-tamper-'));
    try {
      const env = createTestHost(tmp);
      await env.signingStore.generateKeypair();

      const srcDir = createTempPluginDir(
        path.join(tmp, 'src'),
        'cap-plugin',
        {
          schemaVersion: 1,
          id: 'cap-plugin',
          name: '能力插件',
          version: '1.0.0',
          kind: 'capability',
          slots: ['composer.toolbar'],
          entry: 'index.mjs',
          description: '能力插件测试',
        },
        {
          'index.mjs': 'export function activate() {} export function ping() { return "pong"; }',
        },
      );

      const packPath = path.join(tmp, 'cap-plugin.jsllpack');
      const exported = await exportJsllPack({
        pluginDir: srcDir,
        outputPath: packPath,
        sign: true,
        signingStore: env.signingStore,
      });

      const inspectedGood = inspectJsllPack({
        packPath,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      const installed = await installJsllPack({
        packPath,
        previewToken: inspectedGood.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      expect(installed.trustTier).toBe('green');
      expect(installed.trustedCapability).toBe(true);
      expect(installed.plugin.enabled).toBe(true);
      expect(fs.existsSync(path.join(installed.plugin.dir, 'signature.json'))).toBe(false);
      expect(computePluginContentSha256(installed.plugin.dir)).toBe(exported.sha256);

      // 篡改包内 index.mjs 1 字节，保持原 signature.json
      const origEntries = parseZip(fs.readFileSync(packPath));
      const tamperedZip = encodeZip(
        origEntries.map((e) => {
          const data = e.extractBytes();
          if (e.name === 'index.mjs') {
            return {
              name: e.name,
              data: Buffer.from(data.toString('utf8').replace('pong', 'p0ng'), 'utf8'),
            };
          }
          return { name: e.name, data };
        }),
        { deterministic: true },
      );
      const tamperedPath = path.join(tmp, 'tampered.jsllpack');
      fs.writeFileSync(tamperedPath, tamperedZip);

      const inspectedBad = inspectJsllPack({
        packPath: tamperedPath,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      expect(inspectedBad.trustTier).toBe('red');
      expect(inspectedBad.signature.valid).toBe(false);

      // 先卸载原插件，确保篡改包不会落盘
      await uninstallUserPlugin({
        pluginId: 'cap-plugin',
        pluginHost: env.pluginHost,
        pluginDataRoot: env.pluginDataRoot,
      });
      await expect(
        installJsllPack({
          packPath: tamperedPath,
          previewToken: inspectedBad.previewToken!,
          pluginHost: env.pluginHost,
          signingStore: env.signingStore,
        }),
      ).rejects.toThrow(/拒绝安装高危插件包/);
      expect(fs.existsSync(path.join(env.globalDir, 'cap-plugin'))).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('升级保留 plugin-data 配置与密钥、吊销硬拒、禁删 builtin 与卸载清理', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-upgrade-uninstall-'));
    try {
      const env = createTestHost(tmp);

      // 创建内置插件并扫描
      createTempPluginDir(env.builtinDir, 'builtin-plug', {
        schemaVersion: 1,
        id: 'builtin-plug',
        name: '内置插件',
        version: '1.0.0',
        kind: 'bundle',
        description: '不可卸载',
        provides: { rulesDir: 'rules' },
      });
      env.pluginHost.scanAndLoadSync();

      await expect(
        uninstallUserPlugin({
          pluginId: 'builtin-plug',
          pluginHost: env.pluginHost,
          pluginDataRoot: env.pluginDataRoot,
        }),
      ).rejects.toThrow(/仅允许卸载用户全局插件/);

      // 安装 v1.0.0 用户插件并写入配置
      const v1Dir = createTempPluginDir(
        path.join(tmp, 'src-v1'),
        'up-plug',
        {
          schemaVersion: 1,
          id: 'up-plug',
          name: '升级测试',
          version: '1.0.0',
          kind: 'bundle',
          description: 'v1',
          provides: { skillsDir: 'skills' },
          configSchema: [
            { key: 'mode', type: 'string', label: '模式' },
            { key: 'token', type: 'secret', label: '密钥' },
          ],
        },
        { 'skills/s1/SKILL.md': '# v1' },
      );
      const v1Pack = path.join(tmp, 'up-v1.jsllpack');
      await exportJsllPack({ pluginDir: v1Dir, outputPath: v1Pack });

      const v1Inspected = inspectJsllPack({
        packPath: v1Pack,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      const r1 = await installJsllPack({
        packPath: v1Pack,
        previewToken: v1Inspected.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
        enableAfterInstall: true,
      });
      expect(r1.preservedDataDir).toBe(false);

      env.pluginHost.savePluginConfig('up-plug', { mode: 'fast', token: 'sec-123' });

      // 升级到 v2.0.0
      const v2Dir = createTempPluginDir(
        path.join(tmp, 'src-v2'),
        'up-plug',
        {
          schemaVersion: 1,
          id: 'up-plug',
          name: '升级测试',
          version: '2.0.0',
          kind: 'bundle',
          description: 'v2',
          provides: { skillsDir: 'skills' },
          configSchema: [
            { key: 'mode', type: 'string', label: '模式' },
            { key: 'token', type: 'secret', label: '密钥' },
          ],
        },
        { 'skills/s1/SKILL.md': '# v2' },
      );
      const v2Pack = path.join(tmp, 'up-v2.jsllpack');
      const v2Export = await exportJsllPack({ pluginDir: v2Dir, outputPath: v2Pack });

      const v2Inspected = inspectJsllPack({
        packPath: v2Pack,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      const marker = path.join(env.globalDir, 'up-plug', '.active.json');
      const previousMarker = fs.readFileSync(marker, 'utf8');
      const rename = fs.renameSync.bind(fs);
      let publishAttempts = 0;
      const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (path.basename(String(from)).startsWith('.staging-up-plug-')) {
          publishAttempts += 1;
          expect(fs.readFileSync(marker, 'utf8')).toBe(previousMarker);
          if (process.platform === 'win32' && publishAttempts === 1) {
            throw Object.assign(new Error('隔离版本目录暂时占用'), { code: 'EPERM' });
          }
        }
        return rename(from, to);
      });
      const r2 = await installJsllPack({
        packPath: v2Pack,
        previewToken: v2Inspected.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
        enableAfterInstall: true,
      }).finally(() => renameSpy.mockRestore());
      expect(publishAttempts).toBe(process.platform === 'win32' ? 2 : 1);
      expect(r2.preservedDataDir).toBe(true);
      expect(r2.plugin.manifest.version).toBe('2.0.0');
      const cfg = env.pluginHost.getPluginConfig('up-plug');
      expect(cfg.values.mode).toBe('fast');
      expect(cfg.secretKeysSet).toEqual(['token']);

      // 吊销 v2 哈希后重新 inspect / install 必硬拒
      await env.pluginHost.setRevoked({
        sha256: v2Export.sha256,
        pluginId: 'up-plug',
        reason: '存在漏洞',
        revoked: true,
      });
      const inspectedRevoked = inspectJsllPack({
        packPath: v2Pack,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      expect(inspectedRevoked.trustTier).toBe('red');
      expect(inspectedRevoked.revoked).toBe(true);

      // 卸载用户插件：默认保留 plugin-data
      const un1 = await uninstallUserPlugin({
        pluginId: 'up-plug',
        pluginHost: env.pluginHost,
        pluginDataRoot: env.pluginDataRoot,
      });
      expect(un1.uninstalled).toBe(true);
      expect(un1.preservedDataDir).toBe(true);
      expect(fs.existsSync(path.join(env.pluginDataRoot, 'up-plug', 'config.json'))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('bundle 包携带 hooksFile/mcpFile 且 trustBundleHooksMcp=true 时自动放行项目级信任', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-bundle-trust-'));
    try {
      const env = createTestHost(tmp);
      const storagePort = {
        getAppState: (k: string) => env.state.get(k),
        setAppState: (k: string, v: unknown) => {
          env.state.set(k, v);
        },
      };
      const hookEngine = new HookEngine({
        storage: storagePort,
        dataDir: tmp,
        pluginBundles: () => env.pluginHost.listActiveBundles(),
      });
      const mcpManager = new McpClientManager({
        storage: storagePort,
        credentials: {
          hasKey: async () => false,
          getKey: async () => null,
          setKey: async () => {},
          deleteKey: async () => {},
        },
        dataDir: tmp,
        getSanitizedEnv: () => ({}),
        killProcessTree: () => false,
        pluginBundles: () => env.pluginHost.listActiveBundles(),
      });

      const bundleDir = createTempPluginDir(
        path.join(tmp, 'src'),
        'hook-mcp-bundle',
        {
          schemaVersion: 1,
          id: 'hook-mcp-bundle',
          name: 'Hook+MCP 组合包',
          version: '1.0.0',
          kind: 'bundle',
          description: '带钩子与 MCP',
          provides: {
            hooksFile: 'hooks.json',
            mcpFile: 'mcp.json',
          },
        },
        {
          'hooks.json': JSON.stringify({
            hooks: [
              {
                id: 'h1',
                name: 'Hook 1',
                event: 'PreToolUse',
                kind: 'command',
                command: 'echo ok',
              },
            ],
          }),
          'mcp.json': JSON.stringify({
            mcpServers: {
              demo: { command: 'node', args: ['-e', 'process.exit(0)'] },
            },
          }),
        },
      );

      const packPath = path.join(tmp, 'bundle.jsllpack');
      await exportJsllPack({ pluginDir: bundleDir, outputPath: packPath });

      const bundleInspected = inspectJsllPack({
        packPath,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      const res = await installJsllPack({
        packPath,
        previewToken: bundleInspected.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
        hookEngine,
        mcpManager,
        trustBundleHooksMcp: true,
      });
      expect(res.plugin.enabled).toBe(true);

      const hooksOverview = hookEngine.listOverview(null);
      expect(hooksOverview.projectTrustFiles.length).toBe(1);
      const mcpOverview = mcpManager.listOverview('');
      expect(mcpOverview.trustFiles.some((f) => f.status === 'trusted')).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('S17: inspectJsllPackMetadata 流式哈希与结果一致、零快照滞留，且损坏 signature.json 仍可正确定级', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s17-meta-'));
    try {
      clearPreviewSnapshotsForTest();
      const env = createTestHost(tmp);
      await env.signingStore.generateKeypair();

      const srcDir = createTempPluginDir(
        path.join(tmp, 'src'),
        'meta-plug',
        {
          schemaVersion: 1,
          id: 'meta-plug',
          name: 'Meta Plug',
          version: '1.0.0',
          kind: 'capability',
          slots: ['composer.toolbar'],
          entry: 'index.mjs',
          description: 'metadata test',
        },
        {
          'index.mjs': 'export function ping() { return "pong"; }',
          'assets/data.txt': 'hello streaming hash',
        },
      );

      const packPath = path.join(tmp, 'meta-plug.jsllpack');
      await exportJsllPack({
        pluginDir: srcDir,
        outputPath: packPath,
        sign: true,
        signingStore: env.signingStore,
      });

      const meta = inspectJsllPackMetadata({
        packPath,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      // 冷刷新零快照滞留
      expect(getPreviewSnapshotStatsForTest()).toEqual({
        count: 0,
        totalBytes: 0,
        pooledBytes: 0,
        inFlightBytes: 0,
      });

      const full = inspectJsllPack({
        packPath,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      const { previewToken: _tok, ...fullWithoutToken } = full;
      expect(meta).toEqual(fullWithoutToken);
      expect(meta.trustTier).toBe('green');
      expect(meta.signature.valid).toBe(true);

      // 损坏 signature.json 也走流式路径并返回 red（不崩溃）
      const badEntries = parseZip(fs.readFileSync(packPath)).map((e) => ({
        name: e.name,
        data: e.name === 'signature.json' ? Buffer.from('{broken-json', 'utf8') : e.extractBytes(),
      }));
      const badPack = path.join(tmp, 'bad-sig.jsllpack');
      fs.writeFileSync(badPack, encodeZip(badEntries, { deterministic: true }));

      clearPreviewSnapshotsForTest();
      const badMeta = inspectJsllPackMetadata({
        packPath: badPack,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      expect(badMeta.trustTier).toBe('red');
      expect(badMeta.signature.present).toBe(true);
      expect(badMeta.signature.valid).toBe(false);
      expect(badMeta.signature.error).toContain('signature.json 解析失败');
      expect(getPreviewSnapshotStatsForTest().count).toBe(0);
    } finally {
      clearPreviewSnapshotsForTest();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('S17: inFlightPreviewSnapshotBytes 在排队与安装期间继续计入 64 MiB 总预算并在 finally 释放', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s17-inflight-'));
    const makeBoundedRatioPayload = (sizeBytes: number, seedBase: number): Buffer => {
      // 每 64 KiB 块前 8 KiB 填伪随机不可压缩数据、后 56 KiB 填零，压缩比约 8（远低于 100 且远小于 32 MiB ZIP 上限）
      const chunkBytes = 64 * 1024;
      const numChunks = Math.ceil(sizeBytes / chunkBytes);
      const out = Buffer.alloc(sizeBytes);
      let seed = seedBase >>> 0;
      for (let c = 0; c < numChunks; c += 1) {
        const base = c * chunkBytes;
        const limit = Math.min(8 * 1024, sizeBytes - base);
        for (let i = 0; i < limit; i += 1) {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          out[base + i] = (seed >>> 24) & 0xff;
        }
      }
      return out;
    };

    const buildPack = (id: string, version: string, fileCount: number, eachBytes: number, outFile: string, seed: number) => {
      const manifest = {
        schemaVersion: 1,
        id,
        name: id,
        version,
        kind: 'bundle',
        description: 'budget test',
        provides: { rulesDir: 'rules' },
      };
      const zipEntries: Array<{ name: string; data: Buffer }> = [
        { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
        { name: 'rules/r.md', data: Buffer.from('# rule\n', 'utf8') },
      ];
      for (let i = 0; i < fileCount; i += 1) {
        zipEntries.push({
          name: `assets/blob-${i}.bin`,
          data: makeBoundedRatioPayload(eachBytes, seed + i * 97),
        });
      }
      fs.writeFileSync(outFile, encodeZip(zipEntries, { deterministic: true }));
    };

    try {
      clearPreviewSnapshotsForTest();
      const env = createTestHost(tmp);

      // packA = 36 MiB (3 x 12 MiB), packB = 36 MiB, packC = 16 MiB (2 x 8 MiB)
      const packA = path.join(tmp, 'pack-a.jsllpack');
      const packB = path.join(tmp, 'pack-b.jsllpack');
      const packC = path.join(tmp, 'pack-c.jsllpack');
      buildPack('budget-plug', '1.0.0', 3, 12 * 1024 * 1024, packA, 11);
      buildPack('other-big-plug', '1.0.0', 3, 12 * 1024 * 1024, packB, 22);
      buildPack('budget-plug', '2.0.0', 2, 8 * 1024 * 1024, packC, 33);

      const inspA = inspectJsllPack({
        packPath: packA,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      const statsAfterInspA = getPreviewSnapshotStatsForTest();
      expect(statsAfterInspA.count).toBe(1);
      expect(statsAfterInspA.pooledBytes).toBeGreaterThan(35 * 1024 * 1024);
      expect(statsAfterInspA.inFlightBytes).toBe(0);

      // 拦截 setEnabled 让 packA 暂停在 withPluginLifecycleLock 内部
      let releaseGate!: () => void;
      let enteredGate!: () => void;
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      const enteredPromise = new Promise<void>((resolve) => {
        enteredGate = resolve;
      });
      const origSetEnabled = env.pluginHost.setEnabled.bind(env.pluginHost);
      let blockFirst = true;
      const setEnabledSpy = vi
        .spyOn(env.pluginHost, 'setEnabled')
        .mockImplementation(async (pluginId, val, expected) => {
          if (blockFirst && pluginId === 'budget-plug' && val === true) {
            blockFirst = false;
            enteredGate();
            await gatePromise;
          }
          return origSetEnabled(pluginId, val, expected);
        });

      const installAPromise = installJsllPack({
        packPath: packA,
        previewToken: inspA.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
        enableAfterInstall: true,
      });
      await enteredPromise;

      // 此时 packA 已从 previewSnapshots 移出，但必须在 inFlightBytes 中继续占满约 36 MiB
      const midStats = getPreviewSnapshotStatsForTest();
      expect(midStats.count).toBe(0);
      expect(midStats.pooledBytes).toBe(0);
      expect(midStats.inFlightBytes).toBe(statsAfterInspA.pooledBytes);
      expect(midStats.totalBytes).toBe(statsAfterInspA.pooledBytes);

      // 在途 36 MiB + 新预览 36 MiB = 72 MiB > 64 MiB -> 必须拒绝预览 packB
      expect(() =>
        inspectJsllPack({
          packPath: packB,
          pluginHost: env.pluginHost,
          signingStore: env.signingStore,
        }),
      ).toThrow(/上限/);

      // 在途 36 MiB + packC 16 MiB = 52 MiB <= 64 MiB -> 允许预览并可排队安装同插件
      const inspC = inspectJsllPack({
        packPath: packC,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      expect(getPreviewSnapshotStatsForTest().totalBytes).toBeLessThanOrEqual(
        MAX_PREVIEW_SNAPSHOT_TOTAL_BYTES,
      );

      // 让 packC 在锁外排队，验证排队期间两份都计入 inFlightBytes
      const installCPromise = installJsllPack({
        packPath: packC,
        previewToken: inspC.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
        enableAfterInstall: true,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(getPreviewSnapshotStatsForTest().inFlightBytes).toBeGreaterThan(50 * 1024 * 1024);

      releaseGate();
      await Promise.all([installAPromise, installCPromise]);
      setEnabledSpy.mockRestore();

      // 安装完成后 finally 释放全部在途计数
      expect(getPreviewSnapshotStatsForTest()).toEqual({
        count: 0,
        totalBytes: 0,
        pooledBytes: 0,
        inFlightBytes: 0,
      });

      // 释放后 36 MiB 的 packB 可以正常预览
      const inspB = inspectJsllPack({
        packPath: packB,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      expect(inspB.manifest.id).toBe('other-big-plug');

      // 即使安装途中抛错，finally 也必须释放 inFlightBytes
      const failSpy = vi
        .spyOn(env.pluginHost, 'setEnabled')
        .mockRejectedValue(new Error('forced install failure'));
      await expect(
        installJsllPack({
          packPath: packB,
          previewToken: inspB.previewToken!,
          pluginHost: env.pluginHost,
          signingStore: env.signingStore,
          enableAfterInstall: true,
        }),
      ).rejects.toThrow(/forced install failure/);
      failSpy.mockRestore();
      expect(getPreviewSnapshotStatsForTest().inFlightBytes).toBe(0);
    } finally {
      clearPreviewSnapshotsForTest();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1 导出路径安全闸：拒绝空路径、空字节、UNC、非 .jsllpack 扩展名、受保护目录与符号链接', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-export-guard-'));
    try {
      const srcDir = createTempPluginDir(
        path.join(tmp, 'src'),
        'export-guard-plug',
        {
          schemaVersion: 1,
          id: 'export-guard-plug',
          name: 'Export Guard',
          version: '1.0.0',
          kind: 'bundle',
          description: 'guard test',
          provides: { skillsDir: 'skills' },
        },
        { 'skills/s1/SKILL.md': '# ok' },
      );

      const storageDir = path.join(tmp, 'app-data', 'storage');
      const vaultDir = path.join(tmp, 'vault');
      fs.mkdirSync(storageDir, { recursive: true });
      fs.mkdirSync(vaultDir, { recursive: true });

      const policy = {
        storageDir,
        dbPath: path.join(storageDir, 'jiushililu.db'),
        logsDir: path.join(tmp, 'app-data', 'logs'),
        credentialsDir: path.join(tmp, 'app-data', 'credentials'),
        configPath: path.join(tmp, 'app-data', 'config.json'),
        vaultPaths: [vaultDir],
        attachmentRoots: ['pasted-images'],
      };

      // 1. 空路径 / 空字节 / UNC 网络共享路径
      await expect(exportJsllPack({ pluginDir: srcDir, outputPath: '' })).rejects.toThrow(/空/);
      await expect(
        exportJsllPack({ pluginDir: srcDir, outputPath: `${path.join(tmp, 'bad')}\0.jsllpack` }),
      ).rejects.toThrow(/空字节/);
      await expect(
        exportJsllPack({ pluginDir: srcDir, outputPath: '\\\\evil-share\\drop\\plug.jsllpack' }),
      ).rejects.toThrow(/UNC/);
      await expect(
        exportJsllPack({ pluginDir: srcDir, outputPath: '//evil-share/drop/plug.jsllpack' }),
      ).rejects.toThrow(/UNC/);

      // 2. 非 .jsllpack 扩展名与无主文件名
      await expect(
        exportJsllPack({ pluginDir: srcDir, outputPath: path.join(tmp, 'not-pack.zip') }),
      ).rejects.toThrow(/\.jsllpack/);
      await expect(
        exportJsllPack({ pluginDir: srcDir, outputPath: path.join(tmp, 'no-ext') }),
      ).rejects.toThrow(/\.jsllpack/);
      await expect(
        exportJsllPack({ pluginDir: srcDir, outputPath: path.join(tmp, '.jsllpack') }),
      ).rejects.toThrow(/\.jsllpack/);

      // 3. 受保护路径（storageDir / attachmentRoots 内 / vaultPaths / 系统与配置目录）
      await expect(
        exportJsllPack({
          pluginDir: srcDir,
          outputPath: path.join(storageDir, 'evil.jsllpack'),
          pathPolicy: policy,
        }),
      ).rejects.toThrow(/受保护/);
      await expect(
        exportJsllPack({
          pluginDir: srcDir,
          outputPath: path.join(storageDir, 'pasted-images', 'evil.jsllpack'),
          pathPolicy: policy,
        }),
      ).rejects.toThrow(/受保护/);
      await expect(
        exportJsllPack({
          pluginDir: srcDir,
          outputPath: path.join(vaultDir, 'evil.jsllpack'),
          pathPolicy: policy,
        }),
      ).rejects.toThrow(/受保护/);
      await expect(
        exportJsllPack({
          pluginDir: srcDir,
          outputPath: path.join(os.homedir(), '.ssh', 'evil.jsllpack'),
          pathPolicy: policy,
        }),
      ).rejects.toThrow(/受保护/);
      if (process.platform === 'win32') {
        const winDir = process.env.SystemRoot || 'C:\\Windows';
        await expect(
          exportJsllPack({
            pluginDir: srcDir,
            outputPath: path.join(winDir, 'Temp', 'evil.jsllpack'),
          }),
        ).rejects.toThrow(/受保护/);
      }

      // 4. 符号链接 / 目录联接目标拒绝覆盖
      const realVictimDir = path.join(tmp, 'victim-dir');
      fs.mkdirSync(realVictimDir, { recursive: true });
      const junctionDir = path.join(tmp, 'sym-parent');
      let junctionCreated = false;
      try {
        fs.symlinkSync(realVictimDir, junctionDir, process.platform === 'win32' ? 'junction' : 'dir');
        junctionCreated = true;
      } catch {
        junctionCreated = false;
      }
      if (junctionCreated) {
        await expect(
          exportJsllPack({
            pluginDir: srcDir,
            outputPath: path.join(junctionDir, 'escaped.jsllpack'),
          }),
        ).rejects.toThrow(/符号链接|目录联接/);
        expect(fs.existsSync(path.join(realVictimDir, 'escaped.jsllpack'))).toBe(false);
      }

      const victimFile = path.join(tmp, 'victim-target.jsllpack');
      fs.writeFileSync(victimFile, 'untouched', 'utf8');
      const symFile = path.join(tmp, 'link-target.jsllpack');
      let fileSymlinkCreated = false;
      try {
        fs.symlinkSync(victimFile, symFile, 'file');
        fileSymlinkCreated = true;
      } catch {
        fileSymlinkCreated = false;
      }
      if (fileSymlinkCreated) {
        await expect(
          exportJsllPack({
            pluginDir: srcDir,
            outputPath: symFile,
          }),
        ).rejects.toThrow(/符号链接/);
        expect(fs.readFileSync(victimFile, 'utf8')).toBe('untouched');
      }

      // 5. 合法大小写扩展名（.JSLLPACK）可正常导出到安全目录
      const okUpperExt = path.join(tmp, 'safe-out', 'valid.JSLLPACK');
      const okRes = await exportJsllPack({
        pluginDir: srcDir,
        outputPath: okUpperExt,
        pathPolicy: policy,
      });
      expect(fs.existsSync(okRes.outputPath)).toBe(true);
      fs.writeFileSync(okUpperExt, 'previous export');
      const overwritten = await exportJsllPack({ pluginDir: srcDir, outputPath: okUpperExt });
      expect(overwritten.sha256).toBe(okRes.sha256);
      expect(fs.readFileSync(okUpperExt, 'utf8')).not.toBe('previous export');
      expect(fs.readdirSync(path.dirname(okUpperExt))).toEqual([path.basename(okUpperExt)]);
      await expect(exportJsllPack({ pluginDir: srcDir, outputPath: 'relative.jsllpack' }))
        .rejects.toThrow(/绝对路径/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
