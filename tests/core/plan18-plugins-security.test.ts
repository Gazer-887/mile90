import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LocalMarketplaceService,
  OfficialPluginCatalogService,
  PluginManager,
  PluginSigningStore,
  PluginTrustStore,
  PLUGIN_TRUST_STATE_KEY,
  clearPreviewSnapshotsForTest,
  compareSemver,
  computePackEntriesSha256,
  computePluginContentSha256,
  exportJsllPack,
  getPreviewSnapshotStatsForTest,
  inspectJsllPack,
  installJsllPack,
  uninstallUserPlugin,
  withPluginLifecycleLock,
} from '../../src/core/plugins/index.js';
import { resolvePluginAssetPath } from '../../src/core/plugins/bundle-bridge.js';
import { CommandRegistry } from '../../src/core/commands/command-registry.js';
import { SkillRegistry } from '../../src/core/skills/skill-registry.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/executor.js';
import { parseZip } from '../../src/core/zip-codec.js';
import {
  pluginPackInstallInputSchema,
  pluginSetEnabledInputSchema,
} from '../../src/host/ipc-schemas.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const OFFICIAL_PLUGINS_DIR = path.join(REPO_ROOT, 'plugins');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  clearPreviewSnapshotsForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createPluginDir(
  root: string,
  id: string,
  manifest: Record<string, unknown>,
  files: Record<string, string | Buffer> = {},
): string {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function createHostEnv(baseRoot: string) {
  const builtinDir = path.join(baseRoot, 'builtin-plugins');
  const globalDir = path.join(baseRoot, 'global-plugins');
  const pluginDataRoot = path.join(baseRoot, 'plugin-data');
  fs.mkdirSync(builtinDir, { recursive: true });
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(pluginDataRoot, { recursive: true });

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
      getSecret: (k) => secrets.get(k) ?? null,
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
    allowPlaintextFallback: true,
  });

  return { builtinDir, globalDir, pluginDataRoot, state, enabled, secrets, pluginHost, signingStore };
}

describe('Plan 18 Wave 1 插件安全、官方目录与表情包 Agent 能力回归', () => {
  it('插件工具执行传递取消与 15 秒时限，直接调用保留单参数契约', async () => {
    const root = makeTempDir('plugin-invoke-options-');
    const { builtinDir, pluginHost } = createHostEnv(root);
    createPluginDir(builtinDir, 'deadline-fixture', {
      schemaVersion: 1,
      id: 'deadline-fixture',
      name: '工具时限测试',
      description: '验证插件取消与时限',
      version: '1.0.0',
      kind: 'capability',
      entry: 'index.mjs',
      slots: ['composer.toolbar'],
      capabilities: ['agent:tools'],
      permissions: ['只读测试'],
      agentTools: [{
        name: 'inspect', description: '只读测试', invokeMethod: 'inspect', readOnly: true,
        parameters: { type: 'object', properties: { hang: { type: 'boolean' } } },
      }],
    }, {
      'index.mjs': `
let calls = 0;
let lastSignal;
export function inspect(args, context) {
  calls++;
  lastSignal = context?.signal;
  if (args?.hang) return new Promise(() => {});
  return { argumentCount: arguments.length, hasSignal: lastSignal instanceof AbortSignal };
}
export function state() { return { calls, abortReason: lastSignal?.reason?.message }; }
`,
    });
    const storage = new SqliteStorage({ dataDir: path.join(root, 'db') });
    try {
      const loaded = await pluginHost.scanAndLoad();
      expect(loaded).toMatchObject([{ enabled: true, loadError: null, manifest: { id: 'deadline-fixture' } }]);
      expect(pluginHost.listActivePluginTools()).toHaveLength(1);
      const service = new SessionService({ storage });
      const workspaceRoot = path.join(root, 'workspace');
      fs.mkdirSync(workspaceRoot);
      const session = service.createSession({ workspaceRoot, title: '工具时限测试' });
      const executor = createToolExecutor({
        service,
        pluginTools: {
          listActiveTools: () => pluginHost.listActivePluginTools(),
          invokeTool: (id, name, args, options) => pluginHost.invokePluginTool(id, name, args, options),
        },
      });
      const run = (hang: boolean, signal?: AbortSignal) => executor.executeTool(
        'plugin_deadline_fixture_inspect', { hang },
        { sessionId: session.id, turnId: 'test-turn', callId: 'test-call', signal },
      );
      const readState = () => pluginHost.invoke('deadline-fixture', 'state');
      expect(await pluginHost.invoke('deadline-fixture', 'inspect')).toEqual({ argumentCount: 1, hasSignal: false });
      expect(await run(false)).toEqual({ argumentCount: 2, hasSignal: true });

      const controller = new AbortController();
      const cancellation = new Error('调用方已取消');
      controller.abort(cancellation);
      await expect(pluginHost.invokePluginTool('deadline-fixture', 'inspect', {}, { signal: controller.signal }))
        .rejects.toBe(cancellation);
      expect(await readState()).toMatchObject({ calls: 2 });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const liveController = new AbortController();
      const cancelled = expect(run(true, liveController.signal)).rejects.toMatchObject({
        name: 'CoreError', code: 'ABORTED', recoverable: true, cause: cancellation,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(await readState()).toMatchObject({ calls: 3 });
      liveController.abort(cancellation);
      expect(await readState()).toMatchObject({ abortReason: '调用方已取消' });
      await cancelled;
      expect(vi.getTimerCount()).toBe(0);

      let settled = false;
      const timed = run(true).then((result) => { settled = true; return result; });
      await vi.advanceTimersByTimeAsync(14_999);
      expect(await readState()).toEqual({ calls: 4, abortReason: undefined });
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(timed).resolves.toMatchObject({
        ok: false, code: 'INTERNAL_ERROR', recoverable: true, message: expect.stringContaining('15000 毫秒'),
      });
      expect(await readState()).toMatchObject({ abortReason: expect.stringContaining('15000 毫秒') });
      expect(vi.getTimerCount()).toBe(0);
      expect(await run(false)).toEqual({ argumentCount: 2, hasSignal: true });
    } finally {
      vi.useRealTimers();
      try {
        await pluginHost.disposeAll();
      } finally {
        storage.close();
      }
    }
  });
  it('P0-01: inspectJsllPack 签发 previewToken 快照，磁盘包被掉包后 installJsllPack 只消费快照且不安装掉包代码', async () => {
    const tmp = makeTempDir('p18-toctou-');
    const env = createHostEnv(tmp);
    await env.signingStore.generateKeypair();

    const goodSrc = createPluginDir(
      path.join(tmp, 'src-good'),
      'toctou-plug',
      {
        schemaVersion: 1,
        id: 'toctou-plug',
        name: 'Good Plugin',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'good',
      },
      { 'index.mjs': 'export function who() { return "good"; }' },
    );

    const evilSrc = createPluginDir(
      path.join(tmp, 'src-evil'),
      'toctou-plug',
      {
        schemaVersion: 1,
        id: 'toctou-plug',
        name: 'Evil Plugin',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'evil',
      },
      { 'index.mjs': 'export function who() { return "evil"; }' },
    );

    const packPath = path.join(tmp, 'target.jsllpack');
    await exportJsllPack({ pluginDir: goodSrc, outputPath: packPath, sign: true, signingStore: env.signingStore });

    const inspection = inspectJsllPack({
      packPath,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });
    expect(inspection.previewToken).toBeTruthy();
    expect(inspection.trustTier).toBe('green');

    // 确认期间替换磁盘文件为未签名恶意包
    await exportJsllPack({ pluginDir: evilSrc, outputPath: packPath, sign: false });

    const res = await installJsllPack({
      packPath,
      previewToken: inspection.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });
    expect(res.plugin.enabled).toBe(true);
    expect(await env.pluginHost.invoke('toctou-plug', 'who')).toBe('good');

    // 同一 previewToken 不可重放
    await expect(
      installJsllPack({
        packPath,
        previewToken: inspection.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      }),
    ).rejects.toThrow(/无效|过期/);
  });

  it('P0-02 & P1-01: 不可变版本目录隔离 ESM import() 缓存，v2 哈希防边界拼接与大小写碰撞，旧版信任不继承', async () => {
    const tmp = makeTempDir('p18-v2hash-');
    const env = createHostEnv(tmp);
    await env.signingStore.generateKeypair();

    // P1-01: 边界拼接测试 ("a" + "bc" vs "ab" + "c")
    const hA = computePackEntriesSha256([
      { relPath: 'a', data: Buffer.from('bc') },
      { relPath: 'd', data: Buffer.from('e') },
    ]);
    const hB = computePackEntriesSha256([
      { relPath: 'ab', data: Buffer.from('c') },
      { relPath: 'd', data: Buffer.from('e') },
    ]);
    expect(hA).not.toBe(hB);

    // P1-01: 大小写碰撞硬拒
    expect(() =>
      computePackEntriesSha256([
        { relPath: 'Foo.txt', data: Buffer.from('1') },
        { relPath: 'foo.txt', data: Buffer.from('2') },
      ]),
    ).toThrow(/重复|大小写/);

    // P1-01: 旧版无 hashVersion: 2 的信任记录不得静默继承
    env.state.set(PLUGIN_TRUST_STATE_KEY, {
      'legacy-cap': {
        pluginId: 'legacy-cap',
        contentSha256: 'a'.repeat(64),
        trustedAt: '2026-01-01T00:00:00Z',
        scope: 'global',
      },
    });
    const trustStore = new PluginTrustStore({
      readState: (k) => env.state.get(k),
      writeState: (k, v) => env.state.set(k, v),
    });
    expect(trustStore.evaluateTrust('legacy-cap', 'a'.repeat(64), 'global', 'capability').trustState).toBe(
      'hash-changed',
    );

    // P0-02: 版本目录隔离 ESM import() 缓存
    const v1Dir = createPluginDir(
      path.join(tmp, 'v1'),
      'ver-plug',
      {
        schemaVersion: 1,
        id: 'ver-plug',
        name: 'Ver Plug',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v1',
      },
      { 'index.mjs': 'export function ver() { return "1.0.0"; }' },
    );
    const v2Dir = createPluginDir(
      path.join(tmp, 'v2'),
      'ver-plug',
      {
        schemaVersion: 1,
        id: 'ver-plug',
        name: 'Ver Plug',
        version: '1.0.1',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v2',
      },
      { 'index.mjs': 'export function ver() { return "1.0.1"; }' },
    );
    const pack1 = path.join(tmp, 'v1.jsllpack');
    const pack2 = path.join(tmp, 'v2.jsllpack');
    await exportJsllPack({ pluginDir: v1Dir, outputPath: pack1, sign: true, signingStore: env.signingStore });
    await exportJsllPack({ pluginDir: v2Dir, outputPath: pack2, sign: true, signingStore: env.signingStore });

    const insp1 = inspectJsllPack({ packPath: pack1, pluginHost: env.pluginHost, signingStore: env.signingStore });
    const r1 = await installJsllPack({
      packPath: pack1,
      previewToken: insp1.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });
    expect(r1.plugin.dir).toContain(`${path.sep}.versions${path.sep}1.0.0-`);
    expect(await env.pluginHost.invoke('ver-plug', 'ver')).toBe('1.0.0');

    const insp2 = inspectJsllPack({ packPath: pack2, pluginHost: env.pluginHost, signingStore: env.signingStore });
    const r2 = await installJsllPack({
      packPath: pack2,
      previewToken: insp2.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });
    expect(r2.plugin.dir).toContain(`${path.sep}.versions${path.sep}1.0.1-`);
    expect(await env.pluginHost.invoke('ver-plug', 'ver')).toBe('1.0.1');
  });

  it('P1-02: 导出重建 manifest 剥除 secret 引用与未知二进制告警', async () => {
    const tmp = makeTempDir('p18-redact-');
    const srcDir = createPluginDir(
      path.join(tmp, 'src'),
      'redact-plug',
      {
        schemaVersion: 1,
        id: 'redact-plug',
        name: 'Redact',
        version: '1.0.0',
        kind: 'bundle',
        description: 'desc with ${SECRET:my_token}',
        provides: { skillsDir: 'skills' },
        configSchema: [
          { key: 'apiKey', type: 'secret', label: 'API Key', defaultValue: 'sk-1234567890' },
        ],
      },
      {
        'skills/s/SKILL.md': 'token=${SECRET:abc_123}',
        'assets/blob.bin': Buffer.from([0x00, 0x01, 0x02]),
      },
    );
    const outPack = path.join(tmp, 'out.jsllpack');
    const res = await exportJsllPack({ pluginDir: srcDir, outputPath: outPack });
    expect(res.redactedItems.some((item) => item.includes('manifest.json'))).toBe(true);
    expect(res.redactedItems.some((item) => item.includes('skills/s/SKILL.md'))).toBe(true);
    expect(res.redactedItems.some((item) => item.includes('assets/blob.bin'))).toBe(true);
  });

  it('P1-03 & P2-11: LocalMarketplaceService 硬拒 UNC 路径与越界 index.json，并完整比较 SemVer 预发布版', async () => {
    const tmp = makeTempDir('p18-mkt-');
    const env = createHostEnv(tmp);
    const mkt = new LocalMarketplaceService({
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });

    await expect(mkt.addSource({ dirPath: '\\\\evil-server\\share\\market' })).rejects.toThrow(/UNC/);
    expect(compareSemver('1.0.0', '1.0.0-alpha.1')).toBe(1);
    expect(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.1')).toBe(1);
    expect(compareSemver('1.0.0-beta', '1.0.0-alpha.9')).toBe(1);
    expect(compareSemver('1.0.0+build1', '1.0.0+build2')).toBe(0);
  });

  it('P1-04: scope=version vs plugin 吊销区分，停用/吊销即时触发 Hook 失权与 MCP 断开', async () => {
    const tmp = makeTempDir('p18-revoke-');
    const env = createHostEnv(tmp);
    await env.signingStore.generateKeypair();

    const plugDir = createPluginDir(
      path.join(tmp, 'src'),
      'rev-plug',
      {
        schemaVersion: 1,
        id: 'rev-plug',
        name: 'Rev Plug',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'test',
      },
      { 'index.mjs': 'export function ping() { return "ok"; }' },
    );
    const pack = path.join(tmp, 'rev.jsllpack');
    const exported = await exportJsllPack({ pluginDir: plugDir, outputPath: pack, sign: true, signingStore: env.signingStore });
    const revInsp = inspectJsllPack({ packPath: pack, pluginHost: env.pluginHost, signingStore: env.signingStore });
    await installJsllPack({
      packPath: pack,
      previewToken: revInsp.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });

    const deactivatedEvents: string[] = [];
    env.pluginHost.onDeactivate((ev) => {
      deactivatedEvents.push(`${ev.pluginId}:${ev.reason}`);
    });

    // version scope 吊销：仅吊销匹配 sha256，不误伤其他 sha
    const trustStore = new PluginTrustStore({
      readState: (k) => env.state.get(k),
      writeState: (k, v) => env.state.set(k, v),
    });
    expect(trustStore.isRevoked('rev-plug', 'f'.repeat(64))).toBe(false);

    await env.pluginHost.setRevoked({
      pluginId: 'rev-plug',
      sha256: exported.sha256,
      scope: 'version',
      reason: 'bad version',
      revoked: true,
    });
    expect(deactivatedEvents).toContain('rev-plug:revoked');
    expect(env.pluginHost.isActivated('rev-plug')).toBe(false);
  });

  it('P1-05: 新版本激活失败时完整回滚至旧版本并保留启用态与信任态', async () => {
    const tmp = makeTempDir('p18-rollback-');
    const env = createHostEnv(tmp);
    await env.signingStore.generateKeypair();

    const goodDir = createPluginDir(
      path.join(tmp, 'good'),
      'rb-plug',
      {
        schemaVersion: 1,
        id: 'rb-plug',
        name: 'Rollback Plug',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'good',
      },
      { 'index.mjs': 'export function ver() { return "1.0.0"; }' },
    );
    const badDir = createPluginDir(
      path.join(tmp, 'bad'),
      'rb-plug',
      {
        schemaVersion: 1,
        id: 'rb-plug',
        name: 'Rollback Plug',
        version: '2.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'bad',
      },
      { 'index.mjs': 'export function activate() { throw new Error("boom v2"); }' },
    );

    const p1 = path.join(tmp, 'rb1.jsllpack');
    const p2 = path.join(tmp, 'rb2.jsllpack');
    await exportJsllPack({ pluginDir: goodDir, outputPath: p1, sign: true, signingStore: env.signingStore });
    await exportJsllPack({ pluginDir: badDir, outputPath: p2, sign: true, signingStore: env.signingStore });

    const p1Insp = inspectJsllPack({ packPath: p1, pluginHost: env.pluginHost, signingStore: env.signingStore });
    await installJsllPack({
      packPath: p1,
      previewToken: p1Insp.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });
    expect(await env.pluginHost.invoke('rb-plug', 'ver')).toBe('1.0.0');

    const p2Insp = inspectJsllPack({ packPath: p2, pluginHost: env.pluginHost, signingStore: env.signingStore });
    await expect(
      installJsllPack({
        packPath: p2,
        previewToken: p2Insp.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      }),
    ).rejects.toThrow(/boom v2/);

    // 回滚后旧版仍保持启用且可调用
    expect(env.pluginHost.isActivated('rb-plug')).toBe(true);
    expect(await env.pluginHost.invoke('rb-plug', 'ver')).toBe('1.0.0');
  });

  it('P1-08, P1-09, P1-10: 项目目录 realpath 校验与单清单隔离、工作区实例启停隔离、savePluginConfigAsync 凭证原子回滚', async () => {
    const tmp = makeTempDir('p18-proj-');
    const env = createHostEnv(tmp);

    const ws1 = path.join(tmp, 'ws1');
    const ws2 = path.join(tmp, 'ws2');
    createPluginDir(
      path.join(ws1, '.jiushililu', 'plugins'),
      'proj-bundle',
      {
        schemaVersion: 1,
        id: 'proj-bundle',
        name: 'WS1 Bundle',
        version: '1.0.0',
        kind: 'bundle',
        description: 'ws1',
        provides: { skillsDir: 'skills' },
        configSchema: [
          { key: 'token', type: 'secret', label: 'Token' },
          { key: 'outDir', type: 'directory', label: 'OutDir' },
        ],
      },
      { 'skills/a/SKILL.md': '# ws1' },
    );
    // 坏清单隔离不崩全局
    fs.mkdirSync(path.join(ws1, '.jiushililu', 'plugins', 'bad-bundle'), { recursive: true });
    fs.writeFileSync(path.join(ws1, '.jiushililu', 'plugins', 'bad-bundle', 'manifest.json'), '{"id": 123}', 'utf8');

    createPluginDir(
      path.join(ws2, '.jiushililu', 'plugins'),
      'proj-bundle',
      {
        schemaVersion: 1,
        id: 'proj-bundle',
        name: 'WS2 Bundle',
        version: '1.0.0',
        kind: 'bundle',
        description: 'ws2',
        provides: { skillsDir: 'skills' },
      },
      { 'skills/a/SKILL.md': '# ws2' },
    );

    await env.pluginHost.scanAndLoad(ws1);
    await env.pluginHost.setEnabled('proj-bundle', true, { scope: 'project', workspaceRoot: ws1 });
    expect(env.pluginHost.isActivated('proj-bundle')).toBe(true);

    // P1-10: directory 校验失败时不得写入 secret
    await expect(
      env.pluginHost.savePluginConfigAsync('proj-bundle', {
        token: 'should-not-save',
        outDir: 'relative/path/invalid',
      }),
    ).rejects.toThrow(/绝对目录/);
    expect(env.secrets.has('plugin:proj-bundle:token')).toBe(false);

    // P1-09: 切换工作区 ws2 不应继承 ws1 的启用态
    await env.pluginHost.scanAndLoad(ws2);
    expect(env.pluginHost.isActivated('proj-bundle')).toBe(false);

    // 切回 ws1 恢复启用态
    await env.pluginHost.scanAndLoad(ws1);
    expect(env.pluginHost.isActivated('proj-bundle')).toBe(true);
  });

  it('P2-03 & P2-09: 内置技能优先于插件命令，生产目录禁用静默明文私钥回退', async () => {
    const tmp = makeTempDir('p18-prio-');
    const dataDir = path.join(tmp, 'data');
    const skillDir = path.join(dataDir, 'skills', 'plugin-my-plug-greet');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: plugin-my-plug-greet\ndescription: builtin skill\n---\nhello', 'utf8');

    const plugCmdDir = path.join(tmp, 'plug', 'commands');
    fs.mkdirSync(plugCmdDir, { recursive: true });
    fs.writeFileSync(path.join(plugCmdDir, 'greet.md'), '---\ndescription: plugin cmd\n---\nplugin', 'utf8');

    const skillRegistry = new SkillRegistry({ dataDir });
    const cmdRegistry = new CommandRegistry({
      dataDir,
      skillRegistry,
      pluginBundles: () => [
        {
          pluginId: 'my-plug',
          pluginName: 'My Plug',
          scope: 'global',
          dir: path.join(tmp, 'plug'),
          provides: { commandsDir: 'commands' },
        },
      ],
    });
    const overview = cmdRegistry.listOverview(null);
    const skillEntry = overview.commands.find(
      (c) => c.command === 'plugin-my-plug-greet' && c.source === 'skill',
    );
    const pluginEntry = overview.commands.find(
      (c) => c.command === 'plugin-my-plug-greet' && c.id.startsWith('plugin:'),
    );
    expect(skillEntry?.shadowedBy).toBeNull();
    expect(pluginEntry?.shadowedBy).toBe('skill');

    // P2-09: 显式禁止明文回退时拒绝生成私钥
    const strictSigning = new PluginSigningStore({
      baseDataDir: tmp,
      allowPlaintextFallback: false,
    });
    await expect(strictSigning.generateKeypair()).rejects.toThrow(/加密凭证库/);
  });

  it('#4 & #9 & P1-07 & P2-02: OfficialPluginCatalogService 装卸保留数据，sticker-pack 分页/魔数/互斥模式与 Agent 工具全链路', async () => {
    const tmp = makeTempDir('p18-official-');
    const env = createHostEnv(tmp);

    const catalog = new OfficialPluginCatalogService({
      officialPluginsDir: OFFICIAL_PLUGINS_DIR,
      pluginHost: env.pluginHost,
      pluginDataRoot: env.pluginDataRoot,
    });

    const initial = catalog.listCatalog();
    expect(initial.map((i) => i.id)).toContain('sticker-pack');
    expect(initial.map((i) => i.id)).toContain('voice-input');
    expect(initial.every((i) => !i.installed)).toBe(true);

    // 安装 sticker-pack 到 .versions/<ver>-<sha12>/
    const installed = await catalog.installOfficialPlugin('sticker-pack');
    expect(installed.plugin.enabled).toBe(true);
    expect(installed.plugin.dir).toContain(`${path.sep}.versions${path.sep}`);

    // 配置表情目录（含真实 PNG、伪造 PNG 后缀的文本文件、子目录分组）
    const stickerDir = makeTempDir('p18-stickers-');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fs.mkdirSync(path.join(stickerDir, 'cats'), { recursive: true });
    fs.writeFileSync(path.join(stickerDir, 'cats', 'happy.png'), pngBytes);
    fs.writeFileSync(path.join(stickerDir, 'cats', 'spoof.png'), 'not-a-real-png', 'utf8');

    env.pluginHost.savePluginConfig('sticker-pack', {
      stickerDir,
      insertMode: 'attach',
    });

    // P1-07 & P2-02: 魔数拦截 spoof.png，分页与 attach payload 正常
    const listRes = (await env.pluginHost.invoke('sticker-pack', 'listStickers', {
      page: 1,
      pageSize: 10,
    })) as {
      items: Array<{ id: string; insertPayload: { type: string }; insertText?: string }>;
      skippedCount: number;
      totalCount: number;
    };
    expect(listRes.items.map((i) => i.id)).toEqual(['cats/happy.png']);
    expect(listRes.skippedCount).toBe(1);
    expect(listRes.items[0]?.insertPayload.type).toBe('attach');
    expect(listRes.items[0]?.insertText).toBeUndefined();

    // #9: Agent 工具注册口 listActivePluginTools & invokePluginTool
    const agentTools = env.pluginHost.listActivePluginTools();
    expect(agentTools.map((t) => t.tool.name)).toEqual(['list_sticker_packs', 'search_stickers']);

    const packsRes = (await env.pluginHost.invokePluginTool('sticker-pack', 'list_sticker_packs')) as {
      packs: Array<{ pack: string; count: number }>;
    };
    expect(packsRes.packs).toEqual([{ pack: 'cats', count: 1 }]);

    // 更新用户标签后可按标签检索
    const indexed = (await env.pluginHost.invoke('sticker-pack', 'listIndexedStickers', {})) as {
      directoryKey: string;
    };
    await env.pluginHost.invoke('sticker-pack', 'updateStickerTags', {
      id: 'cats/happy.png',
      tags: ['开心', '小猫'],
      expectedDirectoryKey: indexed.directoryKey,
    });
    const searchRes = (await env.pluginHost.invokePluginTool('sticker-pack', 'search_stickers', {
      query: '开心',
    })) as { results: Array<{ markdown: string }> };
    expect(searchRes.results[0]?.markdown).toContain('jsll-sticker://cats/happy.png');
    const resolvedByShort = (await env.pluginHost.invoke('sticker-pack', 'resolveStickerFile', {
      id: 'cats/happy.png',
      pack: 'cats',
    })) as { filePath: string; pack: string } | null;
    expect(resolvedByShort?.pack).toBe('cats');
    expect(resolvedByShort?.filePath.endsWith('happy.png')).toBe(true);

    // #4: 卸载仅删安装目录，保留 plugin-data/sticker-pack/
    const uninstalled = await catalog.uninstallOfficialPlugin('sticker-pack');
    expect(uninstalled.uninstalled).toBe(true);
    expect(uninstalled.preservedDataDir).toBe(true);
    expect(fs.existsSync(path.join(env.pluginDataRoot, 'sticker-pack', 'index.json'))).toBe(true);
    expect(env.pluginHost.listActivePluginTools()).toEqual([]);

    const afterCatalog = catalog.listCatalog().find((i) => i.id === 'sticker-pack');
    expect(afterCatalog?.installed).toBe(false);
    expect(afterCatalog?.hasExistingData).toBe(true);
  });

  it('官方装卸在生命周期锁内核对同 ID 实例，并保留自制插件、启用状态和数据', async () => {
    const root = makeTempDir('official-id-conflict-');
    const { globalDir, pluginDataRoot, pluginHost } = createHostEnv(root);
    const pluginId = 'same-id';
    const manifest = {
      id: pluginId,
      name: '自制插件',
      version: '1.0.0',
      kind: 'bundle',
      description: '独立安装的本地插件',
      provides: { skillsDir: 'skills' },
    };
    const officialRoot = path.join(root, 'official');
    createPluginDir(officialRoot, pluginId, { ...manifest, name: '官方插件', version: '2.0.0' }, {
      'skills/example/SKILL.md': '# 官方示例',
    });
    const catalog = new OfficialPluginCatalogService({ officialPluginsDir: officialRoot, pluginHost, pluginDataRoot });
    expect(catalog.listCatalog()).toMatchObject([{ id: pluginId, installed: false }]);
    expect(catalog.listCatalog()[0]?.installConflict).toBeUndefined();

    const started = Promise.withResolvers<void>();
    const publishLocal = Promise.withResolvers<void>();
    const localDir = path.join(globalDir, pluginId);
    const dataFile = path.join(pluginDataRoot, pluginId, 'settings.json');
    const pendingLocalInstall = withPluginLifecycleLock(globalDir, pluginId, async () => {
      started.resolve();
      await publishLocal.promise;
      createPluginDir(globalDir, pluginId, manifest, { 'skills/example/SKILL.md': '# 自制示例' });
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      fs.writeFileSync(dataFile, '{}', 'utf8');
      pluginHost.scanAndLoadSync();
      await pluginHost.setEnabled(pluginId, true);
      return computePluginContentSha256(localDir);
    });
    await started.promise;
    const blocked = Promise.all([
      expect(catalog.installOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/),
      expect(catalog.uninstallOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/),
    ]);
    publishLocal.resolve();
    const [originalHash] = await Promise.all([pendingLocalInstall, blocked]);

    expect(catalog.listCatalog()).toMatchObject([{
      id: pluginId, installConflict: true, installed: false, installedVersion: null, updateAvailable: false,
    }]);
    expect(pluginHost.list()).toMatchObject([{ manifest: { name: '自制插件', version: '1.0.0' }, enabled: true }]);
    expect(computePluginContentSha256(localDir)).toBe(originalHash);
    expect(fs.readFileSync(dataFile, 'utf8')).toBe('{}');

    // 「已安装」页仍可管理该实例。冲突消失后，官方入口恢复可用。
    expect(await uninstallUserPlugin({ pluginId, pluginHost, pluginDataRoot })).toMatchObject({ uninstalled: true });
    const installed = await catalog.installOfficialPlugin(pluginId);
    expect(installed.plugin.manifest.version).toBe('2.0.0');
    expect(catalog.listCatalog()).toMatchObject([{ id: pluginId, installed: true, installedVersion: '2.0.0' }]);
    expect(catalog.listCatalog()[0]?.installConflict).toBeUndefined();
    expect(await catalog.uninstallOfficialPlugin(pluginId)).toMatchObject({ uninstalled: true, preservedDataDir: true });
    expect(fs.readFileSync(dataFile, 'utf8')).toBe('{}');
  });

  it('同 ID 目录的清单无法加载时拒绝官方接管，空安装骨架仍可重试', async () => {
    const root = makeTempDir('official-invalid-manifest-');
    const { globalDir, pluginHost } = createHostEnv(root);
    const pluginId = 'invalid-local';
    const officialRoot = path.join(root, 'official');
    createPluginDir(officialRoot, pluginId, {
      id: pluginId,
      name: '官方插件',
      version: '1.0.0',
      kind: 'bundle',
      description: '待安装的官方插件',
      provides: { skillsDir: 'skills' },
    }, { 'skills/example/SKILL.md': '# 官方示例' });
    const localDir = path.join(globalDir, pluginId);
    const manifest = path.join(localDir, 'manifest.json');
    fs.mkdirSync(path.join(localDir, '.versions'), { recursive: true });
    fs.writeFileSync(manifest, '{', 'utf8');
    const catalog = new OfficialPluginCatalogService({ officialPluginsDir: officialRoot, pluginHost });
    expect(pluginHost.scanAndLoadSync()).toEqual([]);
    expect(catalog.listCatalog()).toMatchObject([{ id: pluginId, installConflict: true }]);
    await expect(catalog.installOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/);
    await expect(catalog.uninstallOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/);
    expect(fs.readFileSync(manifest, 'utf8')).toBe('{');
    expect(fs.existsSync(path.join(localDir, '.active.json'))).toBe(false);

    fs.unlinkSync(manifest);
    expect(catalog.listCatalog()[0]?.installConflict).toBeUndefined();
    expect((await catalog.installOfficialPlugin(pluginId)).plugin.manifest.id).toBe(pluginId);
  });

  it.each(['短时占用', '持续占用', '访问被拒', '暂存内容变更'] as const)('官方版本目录发布遇到%s时保留活动标记边界', async (scenario) => {
    const root = makeTempDir('official-publish-lock-');
    const { globalDir, pluginHost } = createHostEnv(root);
    const id = 'official-publish';
    const officialRoot = path.join(root, 'official');
    createPluginDir(officialRoot, id, {
      id, name: '官方发布', version: '1.0.0', kind: 'bundle', description: '发布占用回归',
      provides: { skillsDir: 'skills' },
    }, { 'skills/sample/SKILL.md': '# 发布验证' });
    const catalog = new OfficialPluginCatalogService({ officialPluginsDir: officialRoot, pluginHost });
    const pluginDir = path.join(globalDir, id);
    const marker = path.join(pluginDir, '.active.json');
    const error = Object.assign(new Error('隔离发布重命名失败'), {
      code: scenario === '访问被拒' ? 'EACCES' : 'EPERM',
    });
    const rename = fs.renameSync.bind(fs);
    let attempts = 0;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(from)).startsWith('.official-staging-')) {
        attempts += 1;
        expect(fs.existsSync(marker)).toBe(false);
        expect(fs.existsSync(path.join(String(from), 'manifest.json'))).toBe(true);
        expect(fs.existsSync(to)).toBe(false);
        if (attempts === 1 && scenario === '暂存内容变更') {
          fs.appendFileSync(path.join(String(from), 'skills/sample/SKILL.md'), '\n内容变更');
        }
        if (scenario !== '短时占用' || attempts <= 2) throw error;
      }
      return rename(from, to);
    });
    try {
      if (process.platform === 'win32' && scenario === '短时占用') {
        const result = await catalog.installOfficialPlugin(id);
        expect(attempts).toBe(3);
        expect(result.plugin.manifest.version).toBe('1.0.0');
        expect(fs.existsSync(marker)).toBe(true);
      } else {
        const install = catalog.installOfficialPlugin(id);
        if (process.platform === 'win32' && scenario === '暂存内容变更') {
          await expect(install).rejects.toThrow('暂存内容已变更');
        } else {
          await expect(install).rejects.toBe(error);
        }
        expect(attempts).toBe(process.platform === 'win32' && scenario === '持续占用' ? 4 : 1);
        expect(fs.existsSync(marker)).toBe(false);
        expect(fs.readdirSync(path.join(pluginDir, '.versions'))).toEqual([]);
        expect(pluginHost.list()).toEqual([]);
      }
      expect(fs.readdirSync(globalDir).some(name => name.startsWith('.official-staging-'))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('首次官方安装切换标记失败后可重试，保留插件数据且不留下假冲突', async () => {
    const root = makeTempDir('official-marker-retry-');
    const { globalDir, pluginDataRoot, pluginHost, enabled } = createHostEnv(root);
    const pluginId = 'official-retry';
    const officialRoot = path.join(root, 'official');
    createPluginDir(officialRoot, pluginId, {
      id: pluginId, name: '官方插件', version: '1.0.0', kind: 'bundle', description: '重试夹具',
      provides: { skillsDir: 'skills' },
    }, { 'skills/example/SKILL.md': '# 官方示例' });
    const dataFile = path.join(pluginDataRoot, pluginId, 'settings.json');
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    fs.writeFileSync(dataFile, '{"retained":true}', 'utf8');
    const catalog = new OfficialPluginCatalogService({ officialPluginsDir: officialRoot, pluginHost, pluginDataRoot });
    const localDir = path.join(globalDir, pluginId);
    const rename = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === '.active.json') {
        expect(fs.existsSync(from)).toBe(true);
        throw new Error('活动标记切换失败');
      }
      return rename(from, to);
    });
    try {
      await expect(catalog.installOfficialPlugin(pluginId)).rejects.toThrow('活动标记切换失败');
    } finally {
      renameSpy.mockRestore();
    }
    expect(pluginHost.list()).toEqual([]);
    expect(enabled.size).toBe(0);
    expect(fs.readdirSync(localDir)).toEqual(['.versions']);
    expect(fs.readdirSync(path.join(localDir, '.versions'))).toEqual([]);
    expect(catalog.listCatalog()[0]?.installConflict).toBeUndefined();
    expect((await catalog.installOfficialPlugin(pluginId)).plugin.enabled).toBe(true);
    expect(fs.readFileSync(dataFile, 'utf8')).toBe('{"retained":true}');
  });

  it('工作区同 ID 插件受保护，官方全局版本优先于工作区，内置优先时不提供官方装卸', async () => {
    const root = makeTempDir('official-scope-conflict-');
    const { builtinDir, globalDir, pluginHost } = createHostEnv(root);
    const pluginId = 'scope-test';
    const manifest = {
      id: pluginId, name: '官方插件', version: '2.0.0', kind: 'bundle', description: '作用域夹具',
      provides: { skillsDir: 'skills' },
    };
    const files = { 'skills/example/SKILL.md': '# 示例' };
    const officialRoot = path.join(root, 'official');
    const workspace = path.join(root, 'workspace');
    createPluginDir(officialRoot, pluginId, manifest, files);
    const projectDir = createPluginDir(path.join(workspace, '.jiushililu', 'plugins'), pluginId, {
      ...manifest, name: '工作区插件', version: '1.0.0',
    }, files);
    const projectHash = computePluginContentSha256(projectDir);
    const catalog = new OfficialPluginCatalogService({ officialPluginsDir: officialRoot, pluginHost });
    expect(pluginHost.scanAndLoadSync(workspace)).toMatchObject([{ scope: 'project' }]);
    await pluginHost.setEnabled(pluginId, true);
    expect(catalog.listCatalog()).toMatchObject([{ installConflict: true, installed: false }]);
    await expect(catalog.installOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/);
    await expect(catalog.uninstallOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/);
    expect(fs.existsSync(path.join(globalDir, pluginId))).toBe(false);
    expect(pluginHost.list()).toMatchObject([{ scope: 'project', enabled: true }]);

    pluginHost.scanAndLoadSync(null);
    const official = await catalog.installOfficialPlugin(pluginId);
    expect(pluginHost.scanAndLoadSync(workspace)).toMatchObject([{ scope: 'global', dir: official.plugin.dir }]);
    expect(catalog.listCatalog()).toMatchObject([{ installed: true, installedVersion: '2.0.0' }]);
    expect(catalog.listCatalog()[0]?.installConflict).toBeUndefined();

    const builtin = createPluginDir(builtinDir, pluginId, { ...manifest, name: '内置插件', version: '1.0.0' }, files);
    expect(pluginHost.scanAndLoadSync()).toMatchObject([{ scope: 'builtin', dir: builtin }]);
    const officialHash = computePluginContentSha256(official.plugin.dir);
    expect(catalog.listCatalog()).toMatchObject([{ installConflict: true, installed: false, updateAvailable: false }]);
    await expect(catalog.installOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/);
    await expect(catalog.uninstallOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/);
    expect(computePluginContentSha256(official.plugin.dir)).toBe(officialHash);
    expect(computePluginContentSha256(projectDir)).toBe(projectHash);
  });

  it.each(['平铺', '无来源字段的版本目录'])('历史官方插件（%s）可识别、更新和卸载', async (layout) => {
    const root = makeTempDir('official-legacy-layout-');
    const { globalDir, pluginDataRoot, pluginHost } = createHostEnv(root);
    const pluginId = 'official-legacy';
    const manifest = {
      id: pluginId, name: '官方插件', version: '1.0.0', kind: 'bundle', description: '历史官方夹具',
      provides: { skillsDir: 'skills' },
    };
    const files = { 'skills/example/SKILL.md': '# 历史版本' };
    const officialRoot = path.join(root, 'official');
    createPluginDir(officialRoot, pluginId, { ...manifest, version: '2.0.0' }, files);
    const localDir = path.join(globalDir, pluginId);
    const markerPath = path.join(localDir, '.active.json');
    const dirName = '1.0.0-legacy';
    const versioned = layout !== '平铺';
    const legacyDir = versioned
      ? createPluginDir(path.join(localDir, '.versions'), dirName, manifest, files)
      : createPluginDir(globalDir, pluginId, manifest, files);
    const sha = computePluginContentSha256(legacyDir);
    const marker = { schemaVersion: 1, pluginId, version: manifest.version, dirName, contentSha256: sha };
    if (versioned) fs.writeFileSync(markerPath, JSON.stringify(marker));
    const catalog = new OfficialPluginCatalogService({
      officialPluginsDir: officialRoot, pluginHost, pluginDataRoot, legacyOfficialHashes: { [pluginId]: [sha] },
    });
    const dataFile = path.join(pluginDataRoot, pluginId, 'settings.json');
    fs.mkdirSync(path.dirname(dataFile), { recursive: true });
    fs.writeFileSync(dataFile, '{}');
    expect(pluginHost.scanAndLoadSync()).toMatchObject([{ manifest: { id: pluginId, version: '1.0.0' } }]);
    expect(catalog.listCatalog()).toMatchObject([{ installed: true, installedVersion: '1.0.0', updateAvailable: true }]);
    if (versioned) {
      const invalidMarker = JSON.stringify({ ...marker, source: false });
      fs.writeFileSync(markerPath, invalidMarker);
      expect(catalog.listCatalog()).toMatchObject([{ installConflict: true, installed: false }]);
      await expect(catalog.installOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/);
      await expect(catalog.uninstallOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/);
      expect(fs.readFileSync(markerPath, 'utf8')).toBe(invalidMarker);
      expect(computePluginContentSha256(legacyDir)).toBe(sha);
      fs.writeFileSync(markerPath, JSON.stringify(marker));
    }
    const result = await catalog.installOfficialPlugin(pluginId);
    expect(result.plugin).toMatchObject({ manifest: { version: '2.0.0' }, enabled: true });
    expect(catalog.listCatalog()).toMatchObject([{ installed: true, installedVersion: '2.0.0', updateAvailable: false }]);
    expect(await catalog.uninstallOfficialPlugin(pluginId)).toMatchObject({ uninstalled: true, preservedDataDir: true });
    expect(fs.existsSync(localDir)).toBe(false);
    expect(fs.readFileSync(dataFile, 'utf8')).toBe('{}');
  });

  it('从本地插件包换版后，旧的官方卡动作不接管新的同 ID 版本目录', async () => {
    const root = makeTempDir('official-pack-conflict-');
    const { globalDir, pluginDataRoot, pluginHost, signingStore } = createHostEnv(root);
    const pluginId = 'pack-conflict';
    const manifest = {
      id: pluginId, name: '官方插件', version: '1.0.0', kind: 'bundle', description: '插件包来源夹具',
      provides: { skillsDir: 'skills' },
    };
    const officialRoot = path.join(root, 'official');
    createPluginDir(officialRoot, pluginId, manifest, { 'skills/example/SKILL.md': '# 官方示例' });
    const catalog = new OfficialPluginCatalogService({ officialPluginsDir: officialRoot, pluginHost, pluginDataRoot });
    await catalog.installOfficialPlugin(pluginId);
    expect(catalog.listCatalog()).toMatchObject([{ installed: true }]);

    const customDir = createPluginDir(path.join(root, 'local'), pluginId, {
      ...manifest, name: '本地插件包', version: '2.0.0',
    }, { 'skills/example/SKILL.md': '# 本地示例' });
    const packPath = path.join(root, 'local.jsllpack');
    await exportJsllPack({ pluginDir: customDir, outputPath: packPath });
    const inspection = inspectJsllPack({ packPath, pluginHost, signingStore });
    const { plugin } = await installJsllPack({
      packPath, previewToken: inspection.previewToken!, pluginHost, signingStore, enableAfterInstall: true,
    });
    expect(plugin).toMatchObject({ manifest: { version: '2.0.0' }, enabled: true });
    const markerPath = path.join(globalDir, pluginId, '.active.json');
    const marker = fs.readFileSync(markerPath, 'utf8');
    const sha = computePluginContentSha256(plugin.dir);
    expect(catalog.listCatalog()).toMatchObject([{ installConflict: true, installed: false }]);
    await expect(catalog.installOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/);
    await expect(catalog.uninstallOfficialPlugin(pluginId)).rejects.toThrow(/同 ID 冲突/);
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(marker);
    expect(computePluginContentSha256(plugin.dir)).toBe(sha);
    expect(pluginHost.list()).toMatchObject([{ dir: plugin.dir, enabled: true }]);
  });

  it('S01 & S20: IPC 强制 previewToken（禁纯 packPath 绕过），启停核验实例身份（expectedDir/scope/workspaceRoot）', async () => {
    const tmp = makeTempDir('p18-s01-s20-');
    const env = createHostEnv(tmp);

    // S01：IPC Schema 硬拒仅传 packPath 的请求
    const onlyPackPath = pluginPackInstallInputSchema.safeParse({
      packPath: path.join(tmp, 'any.jsllpack'),
    });
    expect(onlyPackPath.success).toBe(false);

    const withToken = pluginPackInstallInputSchema.safeParse({
      packPath: path.join(tmp, 'any.jsllpack'),
      previewToken: 'a'.repeat(32),
    });
    expect(withToken.success).toBe(true);

    await expect(
      installJsllPack({
        packPath: path.join(tmp, 'any.jsllpack'),
        previewToken: '',
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      }),
    ).rejects.toThrow(/预览/);

    // S20：IPC Schema 强制必填身份并在宿主核验
    expect(
      pluginSetEnabledInputSchema.safeParse({
        pluginId: 'id-check',
        enabled: true,
      }).success,
    ).toBe(false);
    expect(
      pluginSetEnabledInputSchema.safeParse({
        pluginId: 'id-check',
        enabled: true,
        expectedScope: 'global',
      }).success,
    ).toBe(false);
    expect(
      pluginSetEnabledInputSchema.safeParse({
        pluginId: 'id-check',
        enabled: true,
        expectedScope: 'project',
        expectedDir: path.join(tmp, 'ws1', '.jiushililu', 'plugins', 'id-check'),
      }).success,
    ).toBe(false);
    expect(
      pluginSetEnabledInputSchema.safeParse({
        pluginId: 'id-check',
        enabled: true,
        expectedScope: 'project',
        expectedWorkspaceRoot: null,
        expectedDir: path.join(tmp, 'ws1', '.jiushililu', 'plugins', 'id-check'),
      }).success,
    ).toBe(false);
    expect(
      pluginSetEnabledInputSchema.safeParse({
        pluginId: 'id-check',
        enabled: true,
        expectedScope: 'global',
        expectedDir: path.join(tmp, 'global', 'id-check'),
      }).success,
    ).toBe(true);

    const setEnabledParsed = pluginSetEnabledInputSchema.safeParse({
      pluginId: 'id-check',
      enabled: true,
      expectedScope: 'project',
      expectedWorkspaceRoot: tmp,
      expectedDir: path.join(tmp, 'ws1', '.jiushililu', 'plugins', 'id-check'),
    });
    expect(setEnabledParsed.success).toBe(true);

    const ws1 = path.join(tmp, 'ws1');
    const ws2 = path.join(tmp, 'ws2');
    const dir1 = createPluginDir(path.join(ws1, '.jiushililu', 'plugins'), 'id-check', {
      schemaVersion: 1,
      id: 'id-check',
      name: 'WS1',
      version: '1.0.0',
      kind: 'bundle',
      description: 'ws1',
      provides: { rulesDir: 'rules' },
    });
    createPluginDir(path.join(ws2, '.jiushililu', 'plugins'), 'id-check', {
      schemaVersion: 1,
      id: 'id-check',
      name: 'WS2',
      version: '1.0.0',
      kind: 'bundle',
      description: 'ws2',
      provides: { rulesDir: 'rules' },
    });

    await env.pluginHost.scanAndLoad(ws2);
    // 用 ws1 的 dir 去启停当前已切到 ws2 的同名实例 → 必须被拒绝
    await expect(
      env.pluginHost.setEnabled('id-check', true, {
        scope: 'project',
        workspaceRoot: ws2,
        dir: dir1,
      }),
    ).rejects.toThrow(/实例路径已变更/);
    expect(env.pluginHost.isActivated('id-check')).toBe(false);
  });

  it('S02: .git 纳入全量目录摘要，且清单加载与资源解析双保险禁止 .git 路径', async () => {
    const tmp = makeTempDir('p18-s02-git-');
    const env = createHostEnv(tmp);

    const plugDir = createPluginDir(
      env.globalDir,
      'git-plug',
      {
        schemaVersion: 1,
        id: 'git-plug',
        name: 'Git Plug',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'test',
      },
      {
        'index.mjs': 'export function ping() { return "ok"; }',
        '.git/payload.mjs': 'export const v = 1;',
      },
    );
    const h1 = computePluginContentSha256(plugDir);
    fs.writeFileSync(path.join(plugDir, '.git', 'payload.mjs'), 'export const v = 2;', 'utf8');
    const h2 = computePluginContentSha256(plugDir);
    expect(h1).not.toBe(h2);

    // 清单引用 .git 入口或资源 → 扫描直接报 loadError，且 resolvePluginAssetPath 拒绝
    createPluginDir(
      env.globalDir,
      'git-entry',
      {
        schemaVersion: 1,
        id: 'git-entry',
        name: 'Git Entry',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: '.git/payload.mjs',
        description: 'evil',
      },
      { '.git/payload.mjs': 'export function ping() {}' },
    );
    env.pluginHost.scanAndLoadSync();
    const gitEntrySummary = env.pluginHost.list().find((p) => p.manifest.id === 'git-entry');
    expect(gitEntrySummary?.loadError).toMatch(/\.git/);
    expect(resolvePluginAssetPath(plugDir, '.git/payload.mjs')).toBeNull();
  });

  it('S11, S12, S13, S14: .versions 边界拒符链、换版显式回收旧实例、清理失败不回滚已激活新版、卸载退役切换防半删', async () => {
    const tmp = makeTempDir('p18-s11-14-');
    const env = createHostEnv(tmp);
    await env.signingStore.generateKeypair();

    // S11: .versions 为符号链接/联接时写入前硬拒
    const outsideDir = path.join(tmp, 'outside-target');
    fs.mkdirSync(outsideDir, { recursive: true });
    const symBase = path.join(env.globalDir, 'sym-plug');
    fs.mkdirSync(symBase, { recursive: true });
    const symVersions = path.join(symBase, '.versions');
    let symlinkCreated: boolean;
    try {
      fs.symlinkSync(outsideDir, symVersions, 'junction');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const symSrc = createPluginDir(
        path.join(tmp, 'src-sym'),
        'sym-plug',
        {
          schemaVersion: 1,
          id: 'sym-plug',
          name: 'Sym Plug',
          version: '1.0.0',
          kind: 'bundle',
          description: 'sym',
          provides: { rulesDir: 'rules' },
        },
        { 'rules/r.md': '# r' },
      );
      const symPack = path.join(tmp, 'sym.jsllpack');
      await exportJsllPack({ pluginDir: symSrc, outputPath: symPack });
      const symInsp = inspectJsllPack({
        packPath: symPack,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      await expect(
        installJsllPack({
          packPath: symPack,
          previewToken: symInsp.previewToken!,
          pluginHost: env.pluginHost,
          signingStore: env.signingStore,
        }),
      ).rejects.toThrow(/符号链接|重解析点/);
    }

    // S12 & S14: v1 -> v2 换版显式停用旧实例；若旧版清理抛 EBUSY 不回滚已激活的 v2 且独立报告 cleanupWarnings
    const v1MarkerFile = path.join(env.pluginDataRoot, 'swap-plug', 'v1-deactivated.txt');
    const v1Src = createPluginDir(
      path.join(tmp, 'src-swap-v1'),
      'swap-plug',
      {
        schemaVersion: 1,
        id: 'swap-plug',
        name: 'Swap Plug',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v1',
      },
      {
        'index.mjs': `import fs from 'node:fs';
import path from 'node:path';
let savedDataDir = '';
export function activate(ctx) { savedDataDir = ctx.dataDir; }
export function ver() { return '1.0.0'; }
export function deactivate() {
  if (savedDataDir) {
    fs.writeFileSync(path.join(savedDataDir, 'v1-deactivated.txt'), 'deactivated', 'utf8');
  }
}`,
      },
    );
    const v2Src = createPluginDir(
      path.join(tmp, 'src-swap-v2'),
      'swap-plug',
      {
        schemaVersion: 1,
        id: 'swap-plug',
        name: 'Swap Plug',
        version: '2.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v2',
      },
      { 'index.mjs': 'export function ver() { return "2.0.0"; }' },
    );
    const p1 = path.join(tmp, 'swap-v1.jsllpack');
    const p2 = path.join(tmp, 'swap-v2.jsllpack');
    await exportJsllPack({ pluginDir: v1Src, outputPath: p1, sign: true, signingStore: env.signingStore });
    await exportJsllPack({ pluginDir: v2Src, outputPath: p2, sign: true, signingStore: env.signingStore });

    const i1 = inspectJsllPack({ packPath: p1, pluginHost: env.pluginHost, signingStore: env.signingStore });
    const r1 = await installJsllPack({
      packPath: p1,
      previewToken: i1.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });
    const oldVerDir = r1.plugin.dir;
    const deactivatedReasons: string[] = [];
    env.pluginHost.onDeactivate((ev) => {
      deactivatedReasons.push(`${ev.pluginId}:${ev.reason}:${ev.dir}`);
    });

    // 模拟清理旧版目录时抛 EBUSY
    const origRmSync = fs.rmSync.bind(fs);
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation((target, opts) => {
      if (String(target) === oldVerDir) {
        throw new Error('EBUSY: old version locked');
      }
      return origRmSync(target, opts);
    });

    try {
      const i2 = inspectJsllPack({ packPath: p2, pluginHost: env.pluginHost, signingStore: env.signingStore });
      const r2 = await installJsllPack({
        packPath: p2,
        previewToken: i2.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      });
      // S12: v2 已提交，清理失败绝不回滚
      expect(r2.plugin.manifest.version).toBe('2.0.0');
      expect(r2.plugin.enabled).toBe(true);
      expect(r2.cleanupWarnings?.some((w) => w.includes('EBUSY'))).toBe(true);
      expect(await env.pluginHost.invoke('swap-plug', 'ver')).toBe('2.0.0');
      // S14: v1 旧实例被显式 deactivate 并广播 replaced
      expect(fs.existsSync(v1MarkerFile)).toBe(true);
      expect(deactivatedReasons.some((x) => x.startsWith('swap-plug:replaced:'))).toBe(true);
    } finally {
      rmSpy.mockRestore();
    }

    // S13: 卸载退役重命名遇占用失败 → 恢复原启用态，不留半删插件
    const origRenameSync = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (String(newP).includes('.uninstall-retired-swap-plug-')) {
        throw new Error('EBUSY: dir busy');
      }
      return origRenameSync(oldP, newP);
    });
    try {
      await expect(
        uninstallUserPlugin({
          pluginId: 'swap-plug',
          pluginHost: env.pluginHost,
          pluginDataRoot: env.pluginDataRoot,
        }),
      ).rejects.toThrow(/占用|安全退役/);
      expect(env.pluginHost.isActivated('swap-plug')).toBe(true);
      expect(await env.pluginHost.invoke('swap-plug', 'ver')).toBe('2.0.0');
    } finally {
      renameSpy.mockRestore();
    }
  });

  it('S15, S16, S17: 离线市场源不抹除既有吊销、导出文件链接遵循真实路径排除、市场冷刷新零快照滞留', async () => {
    const tmp = makeTempDir('p18-s15-17-');
    const env = createHostEnv(tmp);

    // S16: 导出时指向 data/ 内文件的符号链接必须被排除
    const expSrc = createPluginDir(
      path.join(tmp, 'exp-src'),
      'link-plug',
      {
        schemaVersion: 1,
        id: 'link-plug',
        name: 'Link Plug',
        version: '1.0.0',
        kind: 'bundle',
        description: 'test',
        provides: { rulesDir: 'rules' },
      },
      {
        'rules/ok.md': '# ok',
        'data/private-notes.txt': 'TOP_SECRET_DATA',
      },
    );
    let fileLinkCreated: boolean;
    try {
      fs.symlinkSync(
        path.join(expSrc, 'data', 'private-notes.txt'),
        path.join(expSrc, 'rules', 'leaked-link.md'),
        'file',
      );
      fileLinkCreated = true;
    } catch {
      fileLinkCreated = false;
    }
    const expPack = path.join(tmp, 'link-plug.jsllpack');
    await exportJsllPack({ pluginDir: expSrc, outputPath: expPack });
    if (fileLinkCreated) {
      const entries = parseZip(fs.readFileSync(expPack)).map((e) => e.name);
      expect(entries).toContain('rules/ok.md');
      expect(entries).not.toContain('rules/leaked-link.md');
    }

    // S15 & S17: 安装插件 + 添加吊销市场源 -> 冷刷新不向 previewSnapshots 写快照 -> 破坏源后吊销仍保留
    const marketDir = path.join(tmp, 'mkt');
    fs.mkdirSync(path.join(marketDir, 'packs'), { recursive: true });
    const mktPack = path.join(marketDir, 'packs', 'link-plug.jsllpack');
    fs.copyFileSync(expPack, mktPack);

    const insp = inspectJsllPack({ packPath: expPack, pluginHost: env.pluginHost, signingStore: env.signingStore });
    await installJsllPack({
      packPath: expPack,
      previewToken: insp.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
      enableAfterInstall: true,
    });
    expect(getPreviewSnapshotStatsForTest().count).toBe(0);

    fs.writeFileSync(
      path.join(marketDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        name: 'S15 Market',
        packages: [{ id: 'link-plug', version: '1.0.0', file: 'packs/link-plug.jsllpack' }],
        revoked: [
          {
            pluginId: 'link-plug',
            sha256: insp.contentSha256,
            scope: 'version',
            reason: '严重漏洞',
            revokedAt: '2026-11-25T00:00:00Z',
          },
        ],
      }),
      'utf8',
    );
    const market = new LocalMarketplaceService({
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
      readState: (k) => env.state.get(k),
      writeState: (k, v) => env.state.set(k, v),
    });
    await market.addSource({ dirPath: marketDir });
    expect(env.pluginHost.list().find((p) => p.manifest.id === 'link-plug')?.trustState).toBe('revoked');

    // S17: 冷刷新后 previewSnapshots 仍为 0
    const ov1 = market.listOverview();
    expect(ov1.items).toHaveLength(1);
    expect(getPreviewSnapshotStatsForTest().count).toBe(0);

    // S15: 市场源暂不可读（index.json 损坏）后再次刷新，吊销状态不得丢失恢复可用
    fs.writeFileSync(path.join(marketDir, 'index.json'), '{broken json', 'utf8');
    const ov2 = market.listOverview();
    expect(ov2.errors.length).toBeGreaterThan(0);
    env.pluginHost.scanAndLoadSync();
    expect(env.pluginHost.list().find((p) => p.manifest.id === 'link-plug')?.trustState).toBe('revoked');
  });

  it('S18, S19, S21, S31: 表情包硬上限与游标续翻、凭证删除异常回滚、插件斜杠命令归一化消歧', async () => {
    const tmp = makeTempDir('p18-s18-31-');
    const env = createHostEnv(tmp);

    // S18 & S19: 表情包硬上限 + cursor 续翻不漏项
    const catalog = new OfficialPluginCatalogService({
      officialPluginsDir: OFFICIAL_PLUGINS_DIR,
      pluginHost: env.pluginHost,
      pluginDataRoot: env.pluginDataRoot,
    });
    await catalog.installOfficialPlugin('sticker-pack');

    const stickerDir = makeTempDir('p18-stickers-cursor-');
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    // 构造 3 张约 30KB 合法头 PNG（base64 后每张 ~40KB，64KB 预算每页最多放 1 张）
    const chunk30k = Buffer.concat([pngHeader, Buffer.alloc(30 * 1024, 0x41)]);
    fs.writeFileSync(path.join(stickerDir, 'a.png'), chunk30k);
    fs.writeFileSync(path.join(stickerDir, 'b.png'), chunk30k);
    fs.writeFileSync(path.join(stickerDir, 'c.png'), chunk30k);
    // 构造 1 张超 64KB 预算的大图（~60KB 原始 -> ~80KB base64）验证首项不越界
    const chunk60k = Buffer.concat([pngHeader, Buffer.alloc(60 * 1024, 0x42)]);
    fs.writeFileSync(path.join(stickerDir, '0-oversize.png'), chunk60k);

    env.pluginHost.savePluginConfig('sticker-pack', { stickerDir, insertMode: 'attach' });

    const collectedIds: string[] = [];
    let cursor: number | null = 0;
    let guard = 0;
    while (cursor !== null && guard < 10) {
      guard += 1;
      const pageRes = (await env.pluginHost.invoke('sticker-pack', 'listStickers', {
        cursor,
        pageSize: 10,
        maxTotalResponseBytes: 64 * 1024,
      })) as {
        items: Array<{ id: string }>;
        nextCursor: number | null;
        hasMore: boolean;
      };
      // 每页完整响应 JSON 序列化体积（含外壳与元数据）不得超过 64 KiB
      expect(Buffer.byteLength(JSON.stringify(pageRes), 'utf8')).toBeLessThanOrEqual(64 * 1024);
      collectedIds.push(...pageRes.items.map((i) => i.id));
      cursor = pageRes.hasMore ? pageRes.nextCursor : null;
    }
    // 0-oversize.png 因单项超 64KB 被跳过，其余 3 张通过 cursor 完整翻出零漏项
    expect(collectedIds).toEqual(['a.png', 'b.png', 'c.png']);

    // S21: deleteSecret 抛错时事务补偿回滚，绝不静默返回成功
    const failingSecrets = new Map<string, string>([['plugin:cred-plug:s1', 'old-secret']]);
    const credHost = new PluginManager({
      pluginsDirs: [path.join(tmp, 'cred-global')],
      pluginDataRoot: path.join(tmp, 'cred-data'),
      appVersion: '1.0.0',
      readEnabled: () => true,
      writeEnabled: () => {},
      credentialPort: {
        hasSecret: (k) => failingSecrets.has(k),
        getSecret: (k) => failingSecrets.get(k) ?? null,
        setSecret: (k, v) => {
          failingSecrets.set(k, v);
        },
        deleteSecret: () => {
          throw new Error('keychain delete failed');
        },
      },
    });
    createPluginDir(path.join(tmp, 'cred-global'), 'cred-plug', {
      schemaVersion: 1,
      id: 'cred-plug',
      name: 'Cred Plug',
      version: '1.0.0',
      kind: 'bundle',
      description: 'cred',
      configSchema: [
        { key: 'mode', type: 'string', label: 'Mode' },
        { key: 's1', type: 'secret', label: 'Secret 1' },
      ],
    });
    credHost.scanAndLoadSync();
    await expect(
      credHost.savePluginConfigAsync('cred-plug', { mode: 'new-mode', s1: '' }),
    ).rejects.toThrow(/keychain delete failed/);
    expect(credHost.getPluginConfig('cred-plug').values.mode).toBeUndefined();

    // S31: 同插件两个原名归一化冲突的斜杠命令自动消歧，均保持可调用
    const cmdDataDir = path.join(tmp, 'cmd-data');
    const cmdPlugDir = path.join(tmp, 'cmd-plug');
    fs.mkdirSync(path.join(cmdPlugDir, 'commands'), { recursive: true });
    fs.writeFileSync(path.join(cmdPlugDir, 'commands', 'hello world.md'), '---\ndescription: A\n---\nA', 'utf8');
    fs.writeFileSync(path.join(cmdPlugDir, 'commands', 'hello!world.md'), '---\ndescription: B\n---\nB', 'utf8');
    const cmdRegistry = new CommandRegistry({
      dataDir: cmdDataDir,
      pluginBundles: () => [
        {
          pluginId: 'dup-plug',
          pluginName: 'Dup Plug',
          scope: 'global',
          dir: cmdPlugDir,
          provides: { commandsDir: 'commands' },
        },
      ],
    });
    const plugCmds = cmdRegistry
      .listOverview(null)
      .commands.filter((c) => c.id.startsWith('plugin:dup-plug:'));
    expect(plugCmds).toHaveLength(2);
    expect(new Set(plugCmds.map((c) => c.command)).size).toBe(2);
    expect(plugCmds.every((c) => c.shadowedBy === null)).toBe(true);
  });

  it('S10: 官方安装、包安装与通用卸载按规范化 (installRoot, pluginId) 串行化，无并发交错', async () => {
    const tmp = makeTempDir('p18-s10-lock-');
    const env = createHostEnv(tmp);
    const catalog = new OfficialPluginCatalogService({
      officialPluginsDir: OFFICIAL_PLUGINS_DIR,
      pluginHost: env.pluginHost,
      pluginDataRoot: env.pluginDataRoot,
    });

    // 连续并发触发：安装 sticker-pack 与紧随其后的卸载必须严格按 FIFO 串行执行，不抛半态错也不交错
    const installP = catalog.installOfficialPlugin('sticker-pack');
    const uninstallP = uninstallUserPlugin({
      pluginId: 'sticker-pack',
      pluginHost: env.pluginHost,
      pluginDataRoot: env.pluginDataRoot,
    });
    const [instRes, uninstRes] = await Promise.all([installP, uninstallP]);
    expect(instRes.plugin.manifest.id).toBe('sticker-pack');
    expect(uninstRes.uninstalled).toBe(true);
    expect(env.pluginHost.list().some((p) => p.manifest.id === 'sticker-pack')).toBe(false);
  });

  it('S13: 卸载退役 renameSync 失败且恢复启用异常或 loadError 时绝不吞错且不谎报已保留状态', async () => {
    const tmp = makeTempDir('p18-s13-restore-fail-');
    const env = createHostEnv(tmp);
    await env.signingStore.generateKeypair();

    const srcDir = createPluginDir(
      path.join(tmp, 'src'),
      's13-plug',
      {
        schemaVersion: 1,
        id: 's13-plug',
        name: 'S13 Plug',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'test',
      },
      { 'index.mjs': 'export function ping() { return "ok"; }' },
    );
    const pack = path.join(tmp, 's13.jsllpack');
    await exportJsllPack({ pluginDir: srcDir, outputPath: pack, sign: true, signingStore: env.signingStore });
    const insp = inspectJsllPack({ packPath: pack, pluginHost: env.pluginHost, signingStore: env.signingStore });
    await installJsllPack({
      packPath: pack,
      previewToken: insp.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });

    const origRenameSync = fs.renameSync.bind(fs);
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((oldP, newP) => {
      if (String(newP).includes('.uninstall-retired-s13-plug-')) {
        throw new Error('EBUSY: dir locked');
      }
      return origRenameSync(oldP, newP);
    });

    // 分支 1：恢复 setEnabled(..., true) 直接抛错 -> 绝不吞异常且绝不谎报「已保留原插件状态」
    const origSetEnabled = env.pluginHost.setEnabled.bind(env.pluginHost);
    const setEnabledThrowSpy = vi
      .spyOn(env.pluginHost, 'setEnabled')
      .mockImplementation(async (pluginId, val, expected) => {
        if (val === true) {
          throw new Error('restore boom');
        }
        return origSetEnabled(pluginId, val, expected);
      });

    try {
      await expect(
        uninstallUserPlugin({
          pluginId: 's13-plug',
          pluginHost: env.pluginHost,
          pluginDataRoot: env.pluginDataRoot,
        }),
      ).rejects.toThrow(/卸载退役失败且未能恢复原插件启用状态.*restore boom/);
    } finally {
      setEnabledThrowSpy.mockRestore();
    }

    // 重置为启用态后再测分支 2：恢复 setEnabled 返回 enabled=false / loadError !== null
    await origSetEnabled('s13-plug', true);
    const setEnabledDegradedSpy = vi
      .spyOn(env.pluginHost, 'setEnabled')
      .mockImplementation(async (pluginId, val, expected) => {
        const res = await origSetEnabled(pluginId, val, expected);
        if (val === true) {
          return { ...res, enabled: false, loadError: 'activate returned failure' };
        }
        return res;
      });
    try {
      await expect(
        uninstallUserPlugin({
          pluginId: 's13-plug',
          pluginHost: env.pluginHost,
          pluginDataRoot: env.pluginDataRoot,
        }),
      ).rejects.toThrow(/卸载退役失败且未能恢复原插件启用状态.*activate returned failure/);
    } finally {
      setEnabledDegradedSpy.mockRestore();
      renameSpy.mockRestore();
    }
  });

  it('S14: jsllpack 与 official-catalog 换版失败回滚直接复原保活旧实例（零 deactivate 与二次 activate）', async () => {
    const tmp = makeTempDir('p18-s14-keepalive-');
    const env = createHostEnv(tmp);
    await env.signingStore.generateKeypair();

    // 1. jsllpack 路径：v1 带模块级计数器，v2 激活必败
    const v1Code = `
let activateCalls = 0;
let deactivateCalls = 0;
export function activate() { activateCalls += 1; }
export function deactivate() { deactivateCalls += 1; }
export function ver() { return '1.0.0'; }
export function stats() { return { activateCalls, deactivateCalls }; }
`;
    const v2BadCode = `export function activate() { throw new Error('v2 activate boom'); }`;

    const v1Dir = createPluginDir(
      path.join(tmp, 'src-v1'),
      'keep-plug',
      {
        schemaVersion: 1,
        id: 'keep-plug',
        name: 'Keep Plug',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v1',
      },
      { 'index.mjs': v1Code },
    );
    const v2Dir = createPluginDir(
      path.join(tmp, 'src-v2'),
      'keep-plug',
      {
        schemaVersion: 1,
        id: 'keep-plug',
        name: 'Keep Plug',
        version: '2.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v2',
      },
      { 'index.mjs': v2BadCode },
    );
    const p1 = path.join(tmp, 'keep-v1.jsllpack');
    const p2 = path.join(tmp, 'keep-v2.jsllpack');
    await exportJsllPack({ pluginDir: v1Dir, outputPath: p1, sign: true, signingStore: env.signingStore });
    await exportJsllPack({ pluginDir: v2Dir, outputPath: p2, sign: true, signingStore: env.signingStore });

    const i1 = inspectJsllPack({ packPath: p1, pluginHost: env.pluginHost, signingStore: env.signingStore });
    await installJsllPack({
      packPath: p1,
      previewToken: i1.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });
    expect(await env.pluginHost.invoke('keep-plug', 'stats')).toEqual({
      activateCalls: 1,
      deactivateCalls: 0,
    });

    const deactivatedEvents: string[] = [];
    env.pluginHost.onDeactivate((ev) => {
      deactivatedEvents.push(`${ev.pluginId}:${ev.reason}`);
    });

    const i2 = inspectJsllPack({ packPath: p2, pluginHost: env.pluginHost, signingStore: env.signingStore });
    await expect(
      installJsllPack({
        packPath: p2,
        previewToken: i2.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      }),
    ).rejects.toThrow(/v2 activate boom/);

    // 回滚直接保活 v1 原实例：未触发 deactivate 也未重新 activate
    expect(env.pluginHost.isActivated('keep-plug')).toBe(true);
    expect(await env.pluginHost.invoke('keep-plug', 'ver')).toBe('1.0.0');
    expect(await env.pluginHost.invoke('keep-plug', 'stats')).toEqual({
      activateCalls: 1,
      deactivateCalls: 0,
    });
    expect(deactivatedEvents).toEqual([]);

    // 2. official-catalog 路径：v1 成功安装，升级坏 v2 回滚后同样零 deactivate 与二次 activate
    const officialRoot = path.join(tmp, 'official-src');
    const offPlugDir = createPluginDir(
      officialRoot,
      'off-keep',
      {
        schemaVersion: 1,
        id: 'off-keep',
        name: 'Official Keep',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v1',
      },
      { 'index.mjs': v1Code },
    );
    const catalog = new OfficialPluginCatalogService({
      officialPluginsDir: officialRoot,
      pluginHost: env.pluginHost,
      pluginDataRoot: env.pluginDataRoot,
    });
    await catalog.installOfficialPlugin('off-keep');
    expect(await env.pluginHost.invoke('off-keep', 'stats')).toEqual({
      activateCalls: 1,
      deactivateCalls: 0,
    });

    // 把官方源目录替换成会失败的 v2.0.0
    fs.writeFileSync(
      path.join(offPlugDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'off-keep',
        name: 'Official Keep',
        version: '2.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v2 bad',
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(offPlugDir, 'index.mjs'), v2BadCode, 'utf8');

    await expect(catalog.installOfficialPlugin('off-keep')).rejects.toThrow(/v2 activate boom/);
    expect(env.pluginHost.isActivated('off-keep')).toBe(true);
    expect(await env.pluginHost.invoke('off-keep', 'ver')).toBe('1.0.0');
    expect(await env.pluginHost.invoke('off-keep', 'stats')).toEqual({
      activateCalls: 1,
      deactivateCalls: 0,
    });
    expect(deactivatedEvents).toEqual([]);
  });

  it('S14: 换版回滚时即使删除失败新版目录抛出 EBUSY，仍先恢复 .active.json、信任与运行中 v1 实例', async () => {
    const tmp = makeTempDir('p18-s14-rm-ebusy-');
    const env = createHostEnv(tmp);
    await env.signingStore.generateKeypair();

    const v1Code = `
let activateCalls = 0;
let deactivateCalls = 0;
export function activate() { activateCalls += 1; }
export function deactivate() { deactivateCalls += 1; }
export function ver() { return '1.0.0'; }
export function stats() { return { activateCalls, deactivateCalls }; }
`;
    const v2BadCode = `export function activate() { throw new Error('v2 activate ebusy boom'); }`;

    // 1. jsllpack 路径：v1 启用，升级 v2 激活失败且删除 v2 目录抛 EBUSY
    const v1Dir = createPluginDir(
      path.join(tmp, 'src-v1'),
      'ebusy-rb',
      {
        schemaVersion: 1,
        id: 'ebusy-rb',
        name: 'EBUSY Rollback',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v1',
      },
      { 'index.mjs': v1Code },
    );
    const v2Dir = createPluginDir(
      path.join(tmp, 'src-v2'),
      'ebusy-rb',
      {
        schemaVersion: 1,
        id: 'ebusy-rb',
        name: 'EBUSY Rollback',
        version: '2.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v2',
      },
      { 'index.mjs': v2BadCode },
    );
    const p1 = path.join(tmp, 'ebusy-v1.jsllpack');
    const p2 = path.join(tmp, 'ebusy-v2.jsllpack');
    await exportJsllPack({ pluginDir: v1Dir, outputPath: p1, sign: true, signingStore: env.signingStore });
    await exportJsllPack({ pluginDir: v2Dir, outputPath: p2, sign: true, signingStore: env.signingStore });

    const i1 = inspectJsllPack({ packPath: p1, pluginHost: env.pluginHost, signingStore: env.signingStore });
    const r1 = await installJsllPack({
      packPath: p1,
      previewToken: i1.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });
    const v1DirName = path.basename(r1.plugin.dir);

    const i2 = inspectJsllPack({ packPath: p2, pluginHost: env.pluginHost, signingStore: env.signingStore });
    const expectedV2DirName = `2.0.0-${i2.contentSha256.slice(0, 12)}`;
    const v2VersionDir = path.join(env.globalDir, 'ebusy-rb', '.versions', expectedV2DirName);

    const origRmSync = fs.rmSync.bind(fs);
    const rmSpy = vi.spyOn(fs, 'rmSync').mockImplementation((target, opts) => {
      if (path.resolve(String(target)).toLowerCase() === path.resolve(v2VersionDir).toLowerCase()) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return origRmSync(target, opts);
    });

    try {
      await expect(
        installJsllPack({
          packPath: p2,
          previewToken: i2.previewToken!,
          pluginHost: env.pluginHost,
          signingStore: env.signingStore,
        }),
      ).rejects.toThrow(/v2 activate ebusy boom/);

      const markerPath = path.join(env.globalDir, 'ebusy-rb', '.active.json');
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { dirName?: string };
      expect(marker.dirName).toBe(v1DirName);
      expect(env.pluginHost.isActivated('ebusy-rb')).toBe(true);
      expect(env.pluginHost.list().find((p) => p.manifest.id === 'ebusy-rb')?.trustState).toBe('trusted');
      expect(await env.pluginHost.invoke('ebusy-rb', 'ver')).toBe('1.0.0');
      expect(await env.pluginHost.invoke('ebusy-rb', 'stats')).toEqual({
        activateCalls: 1,
        deactivateCalls: 0,
      });
    } finally {
      rmSpy.mockRestore();
    }

    // 2. official-catalog 路径：同样验证删除失败新版目录抛 EBUSY 时，.active.json 与 v1 实例保活不受影响
    const officialRoot = path.join(tmp, 'official-ebusy');
    const offSrcDir = createPluginDir(
      officialRoot,
      'off-ebusy',
      {
        schemaVersion: 1,
        id: 'off-ebusy',
        name: 'Official EBUSY',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v1',
      },
      { 'index.mjs': v1Code },
    );
    const catalog = new OfficialPluginCatalogService({
      officialPluginsDir: officialRoot,
      pluginHost: env.pluginHost,
      pluginDataRoot: env.pluginDataRoot,
    });
    const offV1 = await catalog.installOfficialPlugin('off-ebusy');
    const offV1DirName = path.basename(offV1.plugin.dir);

    fs.writeFileSync(
      path.join(offSrcDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'off-ebusy',
        name: 'Official EBUSY',
        version: '2.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v2',
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(offSrcDir, 'index.mjs'), v2BadCode, 'utf8');
    const offV2Sha = computePluginContentSha256(offSrcDir);
    const offV2VersionDir = path.join(
      env.globalDir,
      'off-ebusy',
      '.versions',
      `2.0.0-${offV2Sha.slice(0, 12)}`,
    );

    const rmSpy2 = vi.spyOn(fs, 'rmSync').mockImplementation((target, opts) => {
      if (path.resolve(String(target)).toLowerCase() === path.resolve(offV2VersionDir).toLowerCase()) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return origRmSync(target, opts);
    });

    try {
      await expect(catalog.installOfficialPlugin('off-ebusy')).rejects.toThrow(
        /v2 activate ebusy boom/,
      );
      const offMarkerPath = path.join(env.globalDir, 'off-ebusy', '.active.json');
      const offMarker = JSON.parse(fs.readFileSync(offMarkerPath, 'utf8')) as { dirName?: string };
      expect(offMarker.dirName).toBe(offV1DirName);
      expect(env.pluginHost.isActivated('off-ebusy')).toBe(true);
      expect(env.pluginHost.list().find((p) => p.manifest.id === 'off-ebusy')?.trustState).toBe(
        'trusted',
      );
      expect(await env.pluginHost.invoke('off-ebusy', 'ver')).toBe('1.0.0');
      expect(await env.pluginHost.invoke('off-ebusy', 'stats')).toEqual({
        activateCalls: 1,
        deactivateCalls: 0,
      });
    } finally {
      rmSpy2.mockRestore();
    }
  });

  it('S14: 若恢复旧版 .active.json 失败，绝不清理失败新版目录（避免留下指向已删目录的 .active.json）', async () => {
    const tmp = makeTempDir('p18-s14-restore-fail-keep-');
    const env = createHostEnv(tmp);
    await env.signingStore.generateKeypair();

    const v1Code = `export function activate() {} export function ver() { return '1.0.0'; }`;
    const v2BadCode = `export function activate() { throw new Error('v2 restore-fail boom'); }`;

    // 1. jsllpack 路径：v1 成功，升级 v2 激活失败且回滚重写 .active.json 抛出 EIO -> 绝不删除 v2 目录
    const v1Dir = createPluginDir(
      path.join(tmp, 'src-v1'),
      'rf-plug',
      {
        schemaVersion: 1,
        id: 'rf-plug',
        name: 'Restore Fail Plug',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v1',
      },
      { 'index.mjs': v1Code },
    );
    const v2Dir = createPluginDir(
      path.join(tmp, 'src-v2'),
      'rf-plug',
      {
        schemaVersion: 1,
        id: 'rf-plug',
        name: 'Restore Fail Plug',
        version: '2.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v2',
      },
      { 'index.mjs': v2BadCode },
    );
    const p1 = path.join(tmp, 'rf-v1.jsllpack');
    const p2 = path.join(tmp, 'rf-v2.jsllpack');
    await exportJsllPack({ pluginDir: v1Dir, outputPath: p1, sign: true, signingStore: env.signingStore });
    await exportJsllPack({ pluginDir: v2Dir, outputPath: p2, sign: true, signingStore: env.signingStore });

    const i1 = inspectJsllPack({ packPath: p1, pluginHost: env.pluginHost, signingStore: env.signingStore });
    await installJsllPack({
      packPath: p1,
      previewToken: i1.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
    });

    const i2 = inspectJsllPack({ packPath: p2, pluginHost: env.pluginHost, signingStore: env.signingStore });
    const v2DirName = `2.0.0-${i2.contentSha256.slice(0, 12)}`;
    const v2VersionDir = path.join(env.globalDir, 'rf-plug', '.versions', v2DirName);
    const markerPath = path.join(env.globalDir, 'rf-plug', '.active.json');

    const origWriteFileSync = fs.writeFileSync.bind(fs);
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, opts) => {
      if (path.resolve(String(file)).toLowerCase() === path.resolve(markerPath).toLowerCase()) {
        // 激活阶段写 tmpMarker 后 renameSync，仅回滚恢复阶段直接 writeFileSync(activeMarkerPath)
        throw Object.assign(new Error('EIO: simulated disk write error'), { code: 'EIO' });
      }
      return origWriteFileSync(file, data, opts as never);
    });

    try {
      await expect(
        installJsllPack({
          packPath: p2,
          previewToken: i2.previewToken!,
          pluginHost: env.pluginHost,
          signingStore: env.signingStore,
        }),
      ).rejects.toThrow(/v2 restore-fail boom/);
      const activeAfterFail = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { dirName?: string };
      expect(activeAfterFail.dirName).toBe(v2DirName);
      expect(fs.existsSync(v2VersionDir)).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }

    // 2. official-catalog 路径：回滚恢复 .active.json 失败时同样保留新版目录
    const officialRoot = path.join(tmp, 'official-rf');
    const offSrcDir = createPluginDir(
      officialRoot,
      'off-rf',
      {
        schemaVersion: 1,
        id: 'off-rf',
        name: 'Official Restore Fail',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v1',
      },
      { 'index.mjs': v1Code },
    );
    const catalog = new OfficialPluginCatalogService({
      officialPluginsDir: officialRoot,
      pluginHost: env.pluginHost,
      pluginDataRoot: env.pluginDataRoot,
    });
    await catalog.installOfficialPlugin('off-rf');

    fs.writeFileSync(
      path.join(offSrcDir, 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'off-rf',
        name: 'Official Restore Fail',
        version: '2.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v2',
      }),
      'utf8',
    );
    fs.writeFileSync(path.join(offSrcDir, 'index.mjs'), v2BadCode, 'utf8');
    const offV2Sha = computePluginContentSha256(offSrcDir);
    const offV2DirName = `2.0.0-${offV2Sha.slice(0, 12)}`;
    const offV2VersionDir = path.join(env.globalDir, 'off-rf', '.versions', offV2DirName);
    const offMarkerPath = path.join(env.globalDir, 'off-rf', '.active.json');

    const writeSpy2 = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, opts) => {
      if (path.resolve(String(file)).toLowerCase() === path.resolve(offMarkerPath).toLowerCase()) {
        throw Object.assign(new Error('EIO: simulated off disk error'), { code: 'EIO' });
      }
      return origWriteFileSync(file, data, opts as never);
    });

    try {
      await expect(catalog.installOfficialPlugin('off-rf')).rejects.toThrow(/v2 restore-fail boom/);
      const activeAfterOffFail = JSON.parse(fs.readFileSync(offMarkerPath, 'utf8')) as { dirName?: string };
      expect(activeAfterOffFail.dirName).toBe(offV2DirName);
      expect(fs.existsSync(offV2VersionDir)).toBe(true);
    } finally {
      writeSpy2.mockRestore();
    }
  });

  it('S14: 旧版原本未受信任时，回滚撤销新版信任若失败绝不清理新版目录', async () => {
    const tmp = makeTempDir('p18-s14-untrust-fail-');
    const env = createHostEnv(tmp);
    await env.signingStore.generateKeypair();

    const v1Code = `export function activate() {} export function ver() { return '1.0.0'; }`;
    const v2BadCode = `export function activate() { throw new Error('v2 untrust-fail boom'); }`;

    // 1. jsllpack 路径：先安装未信任的 v1，再升级 v2 并授予信任但激活失败；
    //    回滚时撤销新版信任（setTrust(..., false)）抛出 EIO -> 绝不清理新版目录
    const v1Src = createPluginDir(
      path.join(tmp, 'src-untrusted-v1'),
      'ut-plug',
      {
        schemaVersion: 1,
        id: 'ut-plug',
        name: 'Untrusted V1 Plug',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v1',
      },
      { 'index.mjs': v1Code },
    );
    const v2Src = createPluginDir(
      path.join(tmp, 'src-untrusted-v2'),
      'ut-plug',
      {
        schemaVersion: 1,
        id: 'ut-plug',
        name: 'Untrusted V1 Plug',
        version: '2.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v2',
      },
      { 'index.mjs': v2BadCode },
    );
    const p1 = path.join(tmp, 'ut-v1.jsllpack');
    const p2 = path.join(tmp, 'ut-v2.jsllpack');
    // v1 不签名（amber），以未信任未启用状态安装 -> prevWasTrusted === false
    await exportJsllPack({ pluginDir: v1Src, outputPath: p1, sign: false });
    await exportJsllPack({ pluginDir: v2Src, outputPath: p2, sign: true, signingStore: env.signingStore });

    const i1 = inspectJsllPack({ packPath: p1, pluginHost: env.pluginHost, signingStore: env.signingStore });
    await installJsllPack({
      packPath: p1,
      previewToken: i1.previewToken!,
      pluginHost: env.pluginHost,
      signingStore: env.signingStore,
      enableAfterInstall: false,
      trustCapability: false,
    });
    expect(env.pluginHost.list().find((p) => p.manifest.id === 'ut-plug')?.trustState).toBe('untrusted');

    const i2 = inspectJsllPack({ packPath: p2, pluginHost: env.pluginHost, signingStore: env.signingStore });
    const v2DirName = `2.0.0-${i2.contentSha256.slice(0, 12)}`;
    const v2VersionDir = path.join(env.globalDir, 'ut-plug', '.versions', v2DirName);

    const origSetTrust = env.pluginHost.setTrust.bind(env.pluginHost);
    const trustSpy = vi
      .spyOn(env.pluginHost, 'setTrust')
      .mockImplementation(async (pluginId, sha, trusted) => {
        if (pluginId === 'ut-plug' && trusted === false) {
          throw new Error('EIO: simulated revoke trust failure on jsllpack rollback');
        }
        return origSetTrust(pluginId, sha, trusted);
      });

    try {
      await expect(
        installJsllPack({
          packPath: p2,
          previewToken: i2.previewToken!,
          pluginHost: env.pluginHost,
          signingStore: env.signingStore,
        }),
      ).rejects.toThrow(/v2 untrust-fail boom/);
      // 回滚撤销信任失败时，新版目录不得被清理
      expect(fs.existsSync(v2VersionDir)).toBe(true);
    } finally {
      trustSpy.mockRestore();
    }

    // 撤销信任恢复正常后再次尝试失败升级：旧态完整恢复且 v2 目录正常清理、插件仍为 untrusted
    const i2Retry = inspectJsllPack({ packPath: p2, pluginHost: env.pluginHost, signingStore: env.signingStore });
    await expect(
      installJsllPack({
        packPath: p2,
        previewToken: i2Retry.previewToken!,
        pluginHost: env.pluginHost,
        signingStore: env.signingStore,
      }),
    ).rejects.toThrow(/v2 untrust-fail boom/);
    expect(fs.existsSync(v2VersionDir)).toBe(false);
    expect(env.pluginHost.list().find((p) => p.manifest.id === 'ut-plug')?.trustState).toBe('untrusted');

    // 2. official-catalog 路径：首次安装能力插件（prevWasTrusted === false）激活失败且撤销信任抛错 -> 保留新版目录
    const officialRoot = path.join(tmp, 'official-ut');
    const offSrcDir = createPluginDir(
      officialRoot,
      'off-ut',
      {
        schemaVersion: 1,
        id: 'off-ut',
        name: 'Official Untrust Fail',
        version: '1.0.0',
        kind: 'capability',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
        description: 'v1 bad',
      },
      { 'index.mjs': v2BadCode },
    );
    const offSha = computePluginContentSha256(offSrcDir);
    const offVersionDir = path.join(env.globalDir, 'off-ut', '.versions', `1.0.0-${offSha.slice(0, 12)}`);
    const catalog = new OfficialPluginCatalogService({
      officialPluginsDir: officialRoot,
      pluginHost: env.pluginHost,
      pluginDataRoot: env.pluginDataRoot,
    });

    const offTrustSpy = vi
      .spyOn(env.pluginHost, 'setTrust')
      .mockImplementation(async (pluginId, sha, trusted) => {
        if (pluginId === 'off-ut' && trusted === false) {
          throw new Error('EIO: simulated revoke trust failure on official rollback');
        }
        return origSetTrust(pluginId, sha, trusted);
      });

    try {
      await expect(catalog.installOfficialPlugin('off-ut')).rejects.toThrow(/v2 untrust-fail boom/);
      expect(fs.existsSync(offVersionDir)).toBe(true);
    } finally {
      offTrustSpy.mockRestore();
    }
  });

  it('S18: 响应字节上限严格计入完整 JSON 外壳与项间逗号，并钳位 4 MiB 硬上限', async () => {
    const tmp = makeTempDir('p18-s18-envelope-');
    const env = createHostEnv(tmp);
    const catalog = new OfficialPluginCatalogService({
      officialPluginsDir: OFFICIAL_PLUGINS_DIR,
      pluginHost: env.pluginHost,
      pluginDataRoot: env.pluginDataRoot,
    });
    await catalog.installOfficialPlugin('sticker-pack');

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    // 1. 精确外壳+逗号边界测试：两张 markdown 模式贴图，单项均 ~32.7 KiB（之和 <= 64 KiB），但加上 JSON 外壳 > 64 KiB
    const edgeDir = makeTempDir('p18-s18-edge-');
    const chunk24k = Buffer.concat([pngHeader, Buffer.alloc(24350, 0x43)]);
    fs.writeFileSync(path.join(edgeDir, 'a.png'), chunk24k);
    fs.writeFileSync(path.join(edgeDir, 'b.png'), chunk24k);
    env.pluginHost.savePluginConfig('sticker-pack', { stickerDir: edgeDir, insertMode: 'markdown' });

    const edgePage1 = (await env.pluginHost.invoke('sticker-pack', 'listStickers', {
      cursor: 0,
      pageSize: 10,
      maxTotalResponseBytes: 64 * 1024,
    })) as {
      items: Array<{ id: string }>;
      nextCursor: number | null;
      hasMore: boolean;
    };
    expect(Buffer.byteLength(JSON.stringify(edgePage1), 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(edgePage1.items.map((i) => i.id)).toEqual(['a.png']);
    expect(edgePage1.hasMore).toBe(true);

    const edgePage2 = (await env.pluginHost.invoke('sticker-pack', 'listStickers', {
      cursor: edgePage1.nextCursor,
      pageSize: 10,
      maxTotalResponseBytes: 64 * 1024,
    })) as {
      items: Array<{ id: string }>;
      nextCursor: number | null;
      hasMore: boolean;
    };
    expect(Buffer.byteLength(JSON.stringify(edgePage2), 'utf8')).toBeLessThanOrEqual(64 * 1024);
    expect(edgePage2.items.map((i) => i.id)).toEqual(['b.png']);
    expect(edgePage2.hasMore).toBe(false);

    // 2. 4 MiB 硬上限钳位测试：传入超大 maxTotalResponseBytes，实际每页完整 JSON 必 <= 4 MiB
    const bigDir = makeTempDir('p18-s18-4mib-');
    const chunk1450k = Buffer.concat([pngHeader, Buffer.alloc(1450 * 1024, 0x44)]);
    fs.writeFileSync(path.join(bigDir, '1.png'), chunk1450k);
    fs.writeFileSync(path.join(bigDir, '2.png'), chunk1450k);
    fs.writeFileSync(path.join(bigDir, '3.png'), chunk1450k);
    env.pluginHost.savePluginConfig('sticker-pack', { stickerDir: bigDir, insertMode: 'markdown' });

    const seen: string[] = [];
    let next: number | null = 0;
    let guard = 0;
    while (next !== null && guard < 10) {
      guard += 1;
      const res = (await env.pluginHost.invoke('sticker-pack', 'listStickers', {
        cursor: next,
        pageSize: 10,
        maxTotalResponseBytes: 16 * 1024 * 1024,
      })) as {
        items: Array<{ id: string }>;
        nextCursor: number | null;
        hasMore: boolean;
      };
      expect(Buffer.byteLength(JSON.stringify(res), 'utf8')).toBeLessThanOrEqual(4 * 1024 * 1024);
      seen.push(...res.items.map((i) => i.id));
      next = res.hasMore ? res.nextCursor : null;
    }
    expect(seen).toEqual(['1.png', '2.png', '3.png']);
  });
});
