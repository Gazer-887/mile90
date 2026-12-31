import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import { PluginHost } from '../../src/host/plugin-host.js';
import { validatePluginManifest, PLUGIN_SLOTS } from '../../src/shared/plugin.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';

function writePlugin(
  root: string,
  id: string,
  manifest: Record<string, unknown>,
  entrySource?: string,
): string {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  if (entrySource !== undefined) {
    fs.writeFileSync(path.join(dir, 'index.mjs'), entrySource, 'utf8');
  }
  return dir;
}

const GOOD_MANIFEST = {
  id: 'demo',
  name: '演示插件',
  version: '1.0.0',
  kind: 'capability',
  slots: ['composer.toolbar'],
  entry: 'index.mjs',
  description: '用于验证插件骨架',
};

test('清单校验：合法清单通过，非法清单给出可读原因', () => {
  const ok = validatePluginManifest(GOOD_MANIFEST);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.manifest.id, 'demo');
    assert.deepEqual(ok.manifest.slots, ['composer.toolbar']);
  }

  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ ...GOOD_MANIFEST, id: 'Bad Id' }, /id 只能是小写字母/],
    [{ ...GOOD_MANIFEST, version: 'v1' }, /semver/],
    [{ ...GOOD_MANIFEST, kind: 'theme' }, /kind/],
    [{ ...GOOD_MANIFEST, slots: [] }, /slots/],
    [{ ...GOOD_MANIFEST, slots: ['unknown.slot'] }, /不支持的槽位/],
    [{ ...GOOD_MANIFEST, entry: '../escape.mjs' }, /entry/],
    [{ ...GOOD_MANIFEST, entry: 'C:/abs.mjs' }, /entry/],
    [{ ...GOOD_MANIFEST, description: '' }, /description/],
  ];
  for (const [manifest, pattern] of cases) {
    const res = validatePluginManifest(manifest);
    assert.equal(res.ok, false, JSON.stringify(manifest));
    if (!res.ok) assert.match(res.reason, pattern);
  }

  // M6-6A：4 大声明式插件槽位白名单
  assert.deepEqual([...PLUGIN_SLOTS], ['composer.toolbar', 'header.status', 'workbench.tab', 'settings.page']);
});

test('PluginHost：扫描、启停、按槽位列出，失败隔离', async () => {
  const ctx = createIsolatedTestContext('jsll-plugin-');
  const pluginsDir = path.join(ctx.dataDir, 'plugins');
  try {
    // 1) 正常插件（带 activate 钩子，记录被调用）
    writePlugin(
      pluginsDir,
      'demo',
      GOOD_MANIFEST,
      'export function activate(ctx) { globalThis.__demoActivated = ctx.pluginId; }\nexport function deactivate() { globalThis.__demoDeactivated = true; }\n',
    );
    // 2) 清单非法
    writePlugin(pluginsDir, 'broken', { ...GOOD_MANIFEST, id: 'broken', version: 'oops' });
    // 3) 目录名与 id 不一致
    writePlugin(pluginsDir, 'mismatch', { ...GOOD_MANIFEST, id: 'other' });
    // 4) 入口文件缺失
    writePlugin(pluginsDir, 'noentry', {
      ...GOOD_MANIFEST,
      id: 'noentry',
      entry: 'missing.mjs',
    });
    // 5) 非插件目录（无清单）
    fs.mkdirSync(path.join(pluginsDir, 'not-a-plugin'), { recursive: true });

    const enabledState = new Map<string, boolean>();
    const host = new PluginHost({
      pluginsDirs: [pluginsDir],
      appVersion: '0.0.0-test',
      readEnabled: (id) => enabledState.get(id) ?? false,
      writeEnabled: (id, enabled) => enabledState.set(id, enabled),
    });

    // 扫描：只有 4 个带清单的目录进列表，非插件目录静默跳过。
    // id 与目录名不一致的那个按**清单 id**（other）列出，loadError 写明目录名不匹配。
    const list = await host.scanAndLoad();
    const ids = list.map((p) => p.manifest.id).sort();
    assert.deepEqual(ids, ['broken', 'demo', 'noentry', 'other']);

    // 默认未启用：没有任何插件被激活
    assert.equal(host.isActivated('demo'), false);
    assert.deepEqual(host.listSlot('composer.toolbar'), []);

    // 启用 demo → activate 钩子被调用、槽位可列出
    const summary = await host.setEnabled('demo', true);
    assert.equal(summary.enabled, true);
    assert.equal((globalThis as Record<string, unknown>).__demoActivated, 'demo');
    assert.equal(host.listSlot('composer.toolbar').length, 1);
    assert.equal(enabledState.get('demo'), true);

    // 停用 → 槽位清空、deactivate 被调用
    await host.setEnabled('demo', false);
    assert.equal(host.isActivated('demo'), false);
    assert.deepEqual(host.listSlot('composer.toolbar'), []);
    assert.equal((globalThis as Record<string, unknown>).__demoDeactivated, true);

    // 清单非法的插件：带 loadError，启用时给出可读拒绝（不是静默失败）
    const broken = list.find((p) => p.manifest.id === 'broken');
    assert.ok(broken?.loadError, '非法清单应带 loadError');
    await assert.rejects(() => host.setEnabled('broken', true), /无法启用/);

    // 入口缺失：启用时把原因记进 loadError，不抛到调用方
    await host.setEnabled('noentry', true);
    const noentry = host.list().find((p) => p.manifest.id === 'noentry');
    assert.equal(noentry?.enabled, false);
    assert.match(noentry?.loadError ?? '', /入口文件不存在/);

    // 目录名与 id 不一致：明确报原因
    const mismatch = list.find((p) => p.manifest.id === 'other');
    assert.match(mismatch?.loadError ?? '', /不一致/);

    await host.disposeAll();
  } finally {
    ctx.cleanup();
  }
});
