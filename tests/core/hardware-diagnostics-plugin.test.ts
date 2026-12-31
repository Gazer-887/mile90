import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { OfficialPluginCatalogService, PluginManager } from '../../src/core/plugins/index.js';
import { HARDWARE_DIAGNOSTICS_PLUGIN_ID, HARDWARE_DIAGNOSTICS_SLOT_ID } from '../../src/shared/plugin.js';

const id = HARDWARE_DIAGNOSTICS_PLUGIN_ID;
const officialDir = fileURLToPath(new URL('../../plugins/', import.meta.url));

type Panel = { sections: Array<{ id: string; items: Array<{ key: string; value: unknown }> }> };

function items(panel: unknown, id: string) {
  const section = (panel as Panel).sections.find((candidate) => candidate.id === id);
  expect(section, id).toBeDefined();
  return Object.fromEntries(section!.items.map(({ key, value }) => [key, value]));
}

it('从官方目录安装后，按声明查询硬件及用户配置的只读磁盘快照', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'jsll-hardware-plugin-'));
  const pluginDataRoot = path.join(root, 'data');
  const manager = new PluginManager({
    pluginsDirs: [path.join(root, 'installed')],
    pluginDataRoot,
    appVersion: '1.0.0',
    readEnabled: () => undefined,
    writeEnabled: () => undefined,
  });
  try {
    const catalog = new OfficialPluginCatalogService({ officialPluginsDir: officialDir, pluginHost: manager });
    expect(catalog.listCatalog().find((entry) => entry.id === id)).toMatchObject({ id, icon: 'cpu', installed: false });
    const { plugin } = await catalog.installOfficialPlugin(id);
    expect(plugin).toMatchObject({ enabled: true, loadError: null, trustState: 'trusted' });
    const panel = plugin.manifest.uiSlots?.find((slot) => slot.id === HARDWARE_DIAGNOSTICS_SLOT_ID);
    expect(panel).toMatchObject({ slot: 'workbench.tab', uiKind: 'action-checklist-panel', icon: 'cpu' });
    expect(plugin.manifest.agentTools?.map(({ name, readOnly }) => ({ name, readOnly }))).toEqual([
      { name: 'inspect_hardware_overview', readOnly: true },
      { name: 'inspect_storage_health', readOnly: true },
    ]);

    const snapshotRoot = path.join(root, '快照');
    const smartDir = path.join(snapshotRoot, 'Smart');
    const deviceDir = path.join(smartDir, '测试硬盘');
    const unrelatedDir = path.join(snapshotRoot, '其他文件');
    await fs.mkdir(deviceDir, { recursive: true });
    await fs.mkdir(unrelatedDir);
    const smartFile = path.join(deviceDir, 'Smart.ini');
    const fixture = Buffer.from('\ufeff[SMART]\r\nDate="2026-12-03 14:32:04"\r\nLife="0"\r\nTemperature="39"\r\nPowerOnHours="580"\r\nPowerOnCount="7"\r\nHostWrites="42"\r\nHealthStatus="2"\r\n', 'utf16le');
    await fs.writeFile(smartFile, fixture);
    await fs.writeFile(path.join(unrelatedDir, 'Smart.ini'), 'Life=91%\n');
    await fs.symlink(unrelatedDir, path.join(smartDir, '目录链接'), process.platform === 'win32' ? 'junction' : 'dir');
    const config = await manager.savePluginConfigAsync(id, { crystalDiskInfoDir: snapshotRoot });
    expect(config.values).toMatchObject({ crystalDiskInfoDir: snapshotRoot });
    const view = await manager.invoke(id, panel!.invokeMethod!);
    expect(items(view, 'cpu')).toMatchObject({ 逻辑处理器: expect.any(Number) });
    expect(items(view, 'memory')).toMatchObject({ 总容量: expect.stringMatching(/GiB$/) });
    expect(items(view, 'graphics')).toHaveProperty('专用显存');
    expect(items(view, 'physical')).toHaveProperty('数量');
    expect(items(view, 'volumes')).toHaveProperty('数量');
    expect(items(view, 'smart-0')).toEqual({
      来源: '来自 CrystalDiskInfo 快照 · 2026-12-03 14:32:04',
      型号: '测试硬盘',
      剩余寿命: '0%', 温度: '39 °C', 通电时长: '580 小时', 通电次数: '7 次',
      主机写入量: '42 GB', 主机读取量: '未公开此项', 健康状态: '警告',
    });
    expect((view as Panel).sections.filter(({ id }) => id.startsWith('smart-'))).toHaveLength(1);
    expect(await fs.readFile(smartFile)).toEqual(fixture);

    const overview = await manager.invokePluginTool(id, 'inspect_hardware_overview', {});
    expect((overview as Panel).sections.map(({ id }) => id)).toEqual(['cpu', 'memory', 'graphics']);
    const abort = AbortSignal.abort(new Error('测试取消'));
    await expect(manager.invoke(id, panel!.invokeMethod!, undefined, { signal: abort })).rejects.toThrow();
  } finally {
    await manager.disposeAll();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'win32')('限制诊断进程的环境，并区分全部查询失败与可用的部分结果', async () => {
  const entry = new URL(`../../plugins/${id}/index.mjs`, import.meta.url).href;
  const script = String.raw`
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
process.env.JSLL_TEST_HOST_SECRET = 'fixture-only';
process.env.USERPROFILE = path.join(process.env.TEMP, 'user-profile');
process.env.PSModulePath = path.join(process.env.TEMP, 'user-modules');
const originalSpawn = cp.spawn;
const originalLstat = fs.lstat;
const originalRealpath = fs.realpath;
const seen = [];
let queryOutput = { physicalDisks: null, logicalDisks: null, graphics: null };
const isNvidia = (file) => /nvidia-smi\.exe$/i.test(file);
fs.lstat = (file, ...args) => isNvidia(file) ? Promise.resolve({ isFile: () => true }) : originalLstat(file, ...args);
fs.realpath = (file, ...args) => isNvidia(file) ? Promise.resolve(file) : originalRealpath(file, ...args);
cp.spawn = (file, args, options) => {
  const executable = path.basename(file).toLowerCase();
  seen.push(executable);
  assert.equal(path.isAbsolute(file), true);
  assert.equal(options.cwd, path.dirname(file));
  const expectedEnv = {
    SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, TEMP: '', TMP: '', PATH: '',
    HOMEDRIVE: '', HOMEPATH: '', LOGONSERVER: '', SYSTEMDRIVE: '', USERDOMAIN: '', USERNAME: '', USERPROFILE: '',
  };
  for (const key of ['TEMP', 'TMP']) if (process.env[key]) expectedEnv[key] = process.env[key];
  if (executable === 'nvidia-smi.exe' && process.env.ProgramFiles) expectedEnv.ProgramFiles = process.env.ProgramFiles;
  if (executable === 'powershell.exe') {
    expectedEnv.USERPROFILE = process.env.SystemRoot;
    expectedEnv.PSModulePath = path.join(path.dirname(file), 'Modules');
    assert.match(args.at(-1), /\$env:PSModulePath = \[IO\.Path\]::Combine\(\$PSHOME, 'Modules'\)/);
  }
  assert.deepEqual(options.env, expectedEnv);
  const output = executable === 'powershell.exe' ? JSON.stringify(queryOutput) : '测试显卡,45';
  const probe = 'if (["JSLL_TEST_HOST_SECRET","PATH","USERNAME","HOMEPATH"].some((key) => process.env[key]) || (process.env.USERPROFILE || "") !== process.argv[2]) process.exit(37); console.log(process.argv[1]);';
  return originalSpawn(process.execPath, ['-e', probe, output, expectedEnv.USERPROFILE], options);
};
syncBuiltinESMExports();
const plugin = await import(process.argv[1]);
try {
  await assert.rejects(plugin.inspectStorageHealth(), /暂时无法读取 Windows 硬件信息，请重试/);
  assert.deepEqual(seen, ['powershell.exe']);
  queryOutput = { physicalDisks: null, logicalDisks: [], graphics: null };
  const panel = await plugin.inspect();
  assert.deepEqual(seen, ['powershell.exe', 'powershell.exe', 'nvidia-smi.exe']);
  const row = (id, key) => panel.sections.find((section) => section.id === id).items.find((item) => item.key === key).value;
  assert.equal(row('volumes', '数量'), 0);
  assert.equal(row('physical', '数量'), '未公开此项');
  assert.equal(row('graphics', '专用显存'), '未公开此项');
  assert.equal(row('graphics', '温度'), '45 °C');
  assert.deepEqual(await plugin.inspect({ temperatureOnly: true }), [{ name: '测试显卡', temperature: '45 °C' }]);
  assert.deepEqual(seen, ['powershell.exe', 'powershell.exe', 'nvidia-smi.exe', 'nvidia-smi.exe']);
  console.log('environment and inventory OK');
} finally {
  plugin.deactivate();
}
`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, entry], {
    timeout: 10_000,
    windowsHide: true,
  });
  expect(stdout.trim()).toBe('environment and inventory OK');
});

it.skipIf(process.platform !== 'win32')('从非系统固定盘和 PATH 中发现便携版硬盘快照', async () => {
  const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'jsll-cdi-discovery-'));
  const fixedDir = path.join(fixtureRoot, 'fixed');
  const pathDir = path.join(fixtureRoot, 'command-path');
  const entry = new URL(`../../plugins/${id}/index.mjs`, import.meta.url).href;
  const script = String.raw`
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const [, entry, fixedDir, pathDir] = process.argv;
const originalRealpath = fs.realpath;
const originalSpawn = cp.spawn;
let logicalDisks = [{ DeviceID: 'Z:' }];
process.env.PATH = pathDir;
fs.realpath = (file, ...args) => /^Z:\\Tools\\CrystalDiskInfo$/i.test(String(file))
  ? originalRealpath(fixedDir) : originalRealpath(file, ...args);
cp.spawn = (file, args, options) => {
  assert.match(file, /powershell\.exe$/i);
  const output = JSON.stringify({ physicalDisks: [], logicalDisks, graphics: [] });
  return originalSpawn(process.execPath, ['-e', 'console.log(process.argv[1]);', output], options);
};
syncBuiltinESMExports();
const plugin = await import(entry);
try {
  const fixed = await plugin.inspectStorageHealth();
  assert.equal(fixed.cdi.path, fixedDir);
  assert.equal(fixed.cdi.entryCount, 1);
  logicalDisks = [];
  const portable = await plugin.inspectStorageHealth();
  assert.equal(portable.cdi.path, pathDir);
  assert.equal(portable.cdi.entryCount, 1);
  await fs.unlink(path.join(pathDir, 'DiskInfo64.exe'));
  const rejected = await plugin.inspectStorageHealth();
  assert.notEqual(rejected.cdi.path, pathDir);
  console.log('fixed drive and PATH OK');
} finally {
  plugin.deactivate();
}
`;
  try {
    for (const root of [fixedDir, pathDir]) {
      const disk = path.join(root, 'Smart', '合成硬盘');
      await fs.mkdir(disk, { recursive: true });
      await fs.writeFile(path.join(disk, 'Smart.ini'), '[SMART]\nTemperature="39"\nHealthStatus="1"\n');
    }
    await fs.writeFile(path.join(pathDir, 'DiskInfo64.exe'), '');
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--input-type=module', '-e', script, entry, fixedDir, pathDir,
    ], { timeout: 10_000, windowsHide: true });
    expect(stdout.trim()).toBe('fixed drive and PATH OK');
  } finally {
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== 'win32')('调用取消、停用和查询超时均终止真实 Windows 进程树', async () => {
  const entry = new URL(`../../plugins/${id}/index.mjs`, import.meta.url).href;
  const script = String.raw`
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
process.env.JSLL_TEST_HOST_SECRET = 'fixture-only';
const originalSpawn = cp.spawn;
const processExists = (pid) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
};
let child, grandchild, stop, started, treeCommand;
const originalExecFileSync = cp.execFileSync;
cp.execFileSync = (file, args, options) => {
  if (/taskkill\.exe$/i.test(file)) treeCommand = { file, args, options };
  return originalExecFileSync(file, args, options);
};
cp.spawn = (file, args, options) => {
  assert.match(file, /powershell\.exe$/i);
  const probe = 'const c=require("node:child_process").spawn(process.execPath,["-e","setTimeout(process.exit, 10000)"],{stdio:"ignore",windowsHide:true});console.log(c.pid);setTimeout(process.exit,10000)';
  child = originalSpawn(process.execPath, ['-e', probe], options);
  let line = '';
  child.stdout.on('data', (data) => {
    line += data.toString();
    if (!line.includes('\n') || started) return;
    grandchild = Number(line.trim());
    started = processExists(child.pid) && grandchild > 0 && processExists(grandchild);
    stop();
  });
  return child;
};
syncBuiltinESMExports();
const plugin = await import(process.argv[1]);
for (const mode of ['abort', 'deactivate', 'timeout']) {
  const controller = new AbortController();
  const reason = new Error('测试期间取消');
  started = false;
  child = grandchild = treeCommand = undefined;
  stop = () => {
    if (mode === 'abort') controller.abort(reason);
    if (mode === 'deactivate') plugin.deactivate();
  };
  try {
    plugin.activate({});
    const expected = { abort: reason, deactivate: /已停用/, timeout: /暂时无法读取 Windows 硬件信息/ };
    await assert.rejects(plugin.inspectStorageHealth({}, { signal: controller.signal }), expected[mode]);
    assert.equal(started, true, '终止前父子进程应真实存在');
    assert.deepEqual(treeCommand.args, ['/PID', String(child.pid), '/T', '/F'], '必须按 PID 清理整棵树');
    assert.equal(path.isAbsolute(treeCommand.file), true);
    assert.equal(treeCommand.options.cwd, path.dirname(treeCommand.file));
    const expectedEnv = {
      SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, TEMP: '', TMP: '', PATH: '',
      HOMEDRIVE: '', HOMEPATH: '', LOGONSERVER: '', SYSTEMDRIVE: '', USERDOMAIN: '', USERNAME: '', USERPROFILE: '',
    };
    for (const key of ['TEMP', 'TMP']) if (process.env[key]) expectedEnv[key] = process.env[key];
    assert.deepEqual(treeCommand.options.env, expectedEnv);
    for (let i = 0; i < 20 && (processExists(child.pid) || processExists(grandchild)); i++) await delay(25);
    assert.equal(processExists(child.pid), false, '终止后应回收父进程');
    assert.equal(processExists(grandchild), false, '终止后应回收子孙进程');
    console.log(mode + ' OK');
  } finally {
    plugin.deactivate();
    for (const pid of [grandchild, child?.pid]) if (pid && processExists(pid)) process.kill(pid, 'SIGKILL');
  }
}
`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, entry], {
    timeout: 15_000,
    windowsHide: true,
  });
  expect(stdout.trim().split(/\r?\n/)).toEqual(['abort OK', 'deactivate OK', 'timeout OK']);
});
