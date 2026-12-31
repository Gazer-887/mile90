import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

export const checks = [
  '准备供应商与会话', '同一会话连续两轮收发', '回复下方出现操作条', '操作条带时间戳',
  '点赞写入并反映在界面', '再点一次撤销点赞', '操作条提供分叉入口', '分叉生成新会话',
  '分叉会话带血缘且内容复制到锚点',
];

// 安装、真实服务、固定历史输出、专用操作等入口只登记，不能当成已验。
export const excluded = [
  ['独立更新交接', ['update']],
  ['安装或真实计费服务', ['desktop-cli-lease', 'injection-regression', 'install']],
  ['宿主和进程专项', ['host', 'lease', 'browser-host', 'browser-service', 'running-and-smart']],
  ['预置数据或模型配置专项', ['genui-heavy', 'genui-render', 'model-options-ui', 'multi-protocol-ui']],
  ['独立界面专项', ['appearance', 'wallpaper-scope', 'composer-layout', 'inline-markdown', 'question-card',
    'remaining', 'side-chat-tab', 'titlebar-layout', 'workbench-multiwindow', 'workbench-multiwindow-ui']],
  ['独立环境矩阵专项', ['b6-matrix']],
].flatMap(([reason, names]) => names.map(name => ({ name, reason })));

export const isRunId = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);

function isolatedEnvironment(tmp, packet, theme) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(path|pathext|systemroot|windir|comspec|systemdrive|lang|display|wayland_display|xauthority|xdg_runtime_dir)$/i.test(key)) env[key] = value;
  }
  const profile = path.join(tmp, 'profile');
  fs.mkdirSync(profile);
  return {
    ...env, HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile, TEMP: tmp, TMP: tmp, TMPDIR: tmp,
    JSL_ACCEPTANCE_PACKET: packet, JSL_THEME: theme,
  };
}

function processExists(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function portClosed(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = ok => { socket.destroy(); resolve(ok); };
    socket.setTimeout(1500, () => finish(false));
    socket.once('connect', () => finish(false));
    socket.once('error', error => finish(error.code === 'ECONNREFUSED'));
  });
}

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function verifyUpdate(data, packet, folder, resources) {
  assert.equal(data.packet, packet, '更新回执归属错误');
  assert.ok(data.passed === true && data.partial === false && data.failed === 0 && data.skipped === 0, '更新场景未完整通过');
  assert.equal(data.consoleErrors, 0);
  assert.deepEqual(data.stages.map(s => s.theme), ['light', 'dark'], '更新阶段缺失或乱序');
  const [first, second] = data.stages;
  assert.deepEqual(first.requests, ['/latest.json', '/setup.exe', '/setup.exe']);
  assert.deepEqual(second.requests, [], '恢复期间重复下载');
  assert.deepEqual(first.checks, ['progress', 'cancel', 'retry', 'busy', 'launch']);
  assert.deepEqual(second.checks, ['interrupted', 'launch']);
  assert.equal(second.before, first.after, '未沿用第一次交接');
  assert.notEqual(second.after, second.before, '复用旧交接状态');
  assert.equal(first.before, null);
  assert.notEqual(first.nonce, second.nonce);
  assert.notEqual(first.screenshot, second.screenshot);
  assert.match(data.packageHash, /^[a-f0-9]{64}$/);
  assert.match(data.manifestHash, /^[a-f0-9]{64}$/);
  assert.equal(resources.length, 5, '更新进程登记不完整');
  const [services, ...processes] = resources;
  assert.equal(services.ports.length, 2);
  assert.equal(new Set(services.ports).size, 2);
  for (const [i, stage] of data.stages.entries()) {
    const { theme, nonce, launches, after, screenshot } = stage;
    assert.ok(isRunId(nonce));
    assert.match(after, /^[a-f0-9]{64}$/);
    assert.equal(stage.passed, true);
    assert.equal(stage.exitCode, 0);
    assert.equal(stage.manifestHash, data.manifestHash);
    assert.equal(stage.packageHash, data.packageHash);
    assert.equal(launches.length, 1, '每次点击必须恰好启动一次');
    const [receipt] = launches;
    assert.deepEqual(receipt, { packet, nonce, pid: processes[2*i+1].pid, hash: data.packageHash });
    assert.notEqual(receipt.pid, stage.pid);
    assert.equal(processes[2*i].pid, stage.pid);
    assert.equal(processes[2*i].ports.length, 1);
    assert.equal(processes[2*i+1].ports.length, 0);
    const image = fs.readFileSync(path.join(folder, theme + '.png'));
    assert.ok(image.length && sha(image) === screenshot, '更新截图不匹配');
  }
}

function verifyDatabase(tmp, sessionId) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
  const file = path.join(tmp, 'data', 'storage', 'jiushililu.db');
  assert.ok(fs.lstatSync(file).isFile() && fs.realpathSync(file) === path.join(fs.realpathSync(tmp), path.relative(tmp, file)), '隔离库路径无效');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check);
    const foreignKeys = db.prepare('PRAGMA foreign_key_check').all().length;
    assert.deepEqual(integrity, ['ok'], '隔离库完整性异常');
    assert.equal(foreignKeys, 0, '隔离库外键异常');
    if (sessionId === null) return { integrity: 'ok', foreignKeys };
    const turns = db.prepare('SELECT id,status FROM turns WHERE session_id=? ORDER BY seq').all(sessionId);
    assert.deepEqual(turns.map(t => t.status), ['completed', 'completed'], '未完成同一会话的连续两轮');
    const messages = db.prepare("SELECT role,content FROM messages WHERE session_id=? AND turn_id=? AND role IN ('user','assistant') ORDER BY seq");
    const actual = turns.map(t => messages.all(sessionId, t.id).map(m => [m.role, m.content]));
    assert.deepEqual(actual, [
      [['user', '你好'], ['assistant', '这是第一条回复。']],
      [['user', '请继续'], ['assistant', '这是第二条回复。']],
    ], '同一会话的两轮收发未完整落库');
    return { integrity: 'ok', foreignKeys };
  } finally { db.close(); }
}

async function drive({ root, name, theme, packet, timeoutMs }, tmp, result) {
  const windows = process.platform === 'win32';
  const worker = spawn(process.execPath, ['scripts/acceptance/' + name + '-acceptance.mjs', '--suite'], {
    cwd: root, env: isolatedEnvironment(tmp, packet, theme), stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    detached: !windows, windowsHide: true,
  });
  const resources = [];
  worker.on('message', message => resources.push(message));
  function stop() {
    if (!worker.pid || worker.exitCode !== null || worker.signalCode !== null) return;
    if (windows) {
      spawnSync('taskkill.exe', ['/PID', String(worker.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
    } else {
      try { process.kill(-worker.pid, 'SIGKILL'); } catch { /* 退出竞态由下方复查 */ }
    }
    if (worker.exitCode === null && worker.signalCode === null) worker.kill('SIGKILL');
  }
  const interrupt = () => { result.interrupted = true; stop(); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const timer = setTimeout(() => { result.timedOut = true; stop(); }, timeoutMs);
  try {
    result.exitCode = await new Promise((resolve, reject) => {
      worker.once('error', reject);
      worker.once('close', resolve);
    });
  } finally {
    clearTimeout(timer);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
  }
  for (const { pid, ports } of resources) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0 && Array.isArray(ports), '无效进程或端口记录');
    if (processExists(pid)) result.residuals.push('pid:' + pid);
    for (const port of ports) {
      assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, '无效端口');
      if (!await portClosed(port)) result.residuals.push('port:' + port);
    }
  }
  assert.ok(!result.interrupted && !result.timedOut, result.interrupted ? '验收中断' : '验收超时');
  assert.equal(result.exitCode, 0, '场景进程退出异常');
  assert.equal(result.residuals.length, 0, '存在进程或端口残留');
  if (name === 'update') return resources;
  assert.ok(resources.length === 1 && resources[0].ports.length === 2 && new Set(resources[0].ports).size === 2,
    '缺少或重复记录桌面进程及两处监听端口');
}

export async function runScenario(options) {
  const { name, theme, packet, folder } = options;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-suite-'));
  const result = {
    name, theme, passed: false, partial: true, skipped: 0, failed: 0, exitCode: null,
    timedOut: false, checks: 0, residuals: [],
  };
  try {
    const resources = await drive(options, tmp, result);
    const file = path.join(folder, 'result.json');
    assert.ok(fs.lstatSync(file).isFile(), '缺少场景结果文件');
    const bytes = fs.readFileSync(file);
    result.resultSha256 = createHash('sha256').update(bytes).digest('hex');
    const data = JSON.parse(bytes);
    if (name === 'update') {
      verifyUpdate(data, packet, folder, resources);
      result.database = verifyDatabase(tmp, null);
      Object.assign(result, { sequence: data, checks: data.stages.flatMap(s => s.checks).length, passed: true, partial: false });
    } else {
      assert.ok(data.packet === packet && data.theme === theme, '场景归属不匹配');
      assert.ok(data.passed === true && data.partial === false && data.skipped === 0 && data.failed === 0, '场景有失败、缺项或跳过');
      assert.ok(data.consoleErrors === 0 && data.turns === 2 && typeof data.sessionId === 'string' && data.sessionId, '控制台报错或会话记录无效');
      assert.deepEqual(data.results.map(item => item.name), checks, '检查清单不完整');
      for (const item of data.results) {
        assert.ok(item.ok === true && !item.skipped && !item.partial, '检查未通过 ' + item.name);
      }
      result.database = verifyDatabase(tmp, data.sessionId);
      result.consoleErrors = data.consoleErrors;
      result.turns = data.turns;
      result.checks = data.results.length;
      result.partial = false;
      result.passed = true;
    }
  } catch (error) {
    result.error = error.message;
  } finally {
    try {
      assert.ok(fs.lstatSync(tmp).isDirectory());
      fs.rmSync(tmp, { recursive: true, maxRetries: 4, retryDelay: 300 });
    } catch {
      result.passed = false;
      result.partial = true;
      result.error = '隔离目录清理失败';
      result.residuals.push(path.basename(tmp));
    }
  }
  result.failed = Number(!result.passed);
  return result;
}
