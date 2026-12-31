import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { safeDirectory } from '../quality/engine.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const cli = 'build/cli/m90.exe';
const vault = 'build/vault-prompt/jsll-vault-prompt.exe';
const sandbox = 'build/sandbox/jsll-sandbox-exec.exe';
const defaultCliExe = path.join(root, cli);
const vaultExe = path.join(root, vault);
const sandboxExe = path.join(root, sandbox);
const proxyHttp = 'http://127.0.0.1:9';
const proxySocks = 'socks5://127.0.0.1:9';
const summary = { A: {}, B: [], errors: [] };
const b64 = value => Buffer.from(value, 'utf8').toString('base64');

function parseArgs(argv) {
  let cliExe = defaultCliExe;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--cli-exe' || !argv[i + 1] || argv[i + 1].startsWith('--')) {
      throw new Error('用法：node scripts/acceptance/b6-matrix-acceptance.mjs [--cli-exe <路径>]');
    }
    cliExe = path.resolve(argv[++i]);
  }
  return { cliExe };
}

function fixture(tmp, name) {
  const base = path.join(tmp, name);
  const data = path.join(base, '数据 目录');
  const work = path.join(base, '工作 区');
  const outside = path.join(base, '外部 目录');
  const profile = path.join(base, '用户 目录');
  const storage = path.join(data, 'storage');
  for (const dir of [storage, work, outside, profile]) fs.mkdirSync(dir, { recursive: true });
  for (const dir of [data, storage]) fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'matrix\n');
  const env = {
    HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile, TEMP: base, TMP: base, TMPDIR: base,
    HTTP_PROXY: proxyHttp, HTTPS_PROXY: proxyHttp, http_proxy: proxyHttp, https_proxy: proxyHttp,
    ALL_PROXY: proxySocks, all_proxy: proxySocks, JIUSHILILU_TEST_MODE: '1', JIUSHILILU_DATA_DIR: data,
  };
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'windir', 'ComSpec', 'SystemDrive']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { base, data, work, outside, storage, env, db: path.join(storage, 'jiushililu.db') };
}

function launch(file, args, env, cwd = root) {
  const child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const run = { child, out: '', err: '', error: null, closed: false };
  for (const [stream, key] of [[child.stdout, 'out'], [child.stderr, 'err']]) {
    if (stream) stream.setEncoding('utf8').on('data', chunk => { run[key] += chunk; });
  }
  run.done = new Promise(resolve => {
    let settled = false;
    const finish = code => {
      if (!settled) {
        settled = true;
        resolve(code);
      }
    };
    child.once('error', error => { run.error = error; finish(null); });
    child.once('close', code => { run.closed = true; finish(code); });
  });
  return run;
}

async function stop(run) {
  const { child } = run;
  if (child.pid && !run.closed && child.exitCode === null && child.signalCode === null) {
    const kill = spawnSync(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 8000 });
    if (kill.status !== 0 && !run.closed) {
      child.kill();
      await bounded(run.done, 6000, '子进程退出');
      throw new Error('无法确认子进程树已完整退出');
    }
  }
  await bounded(run.done, 6000, '子进程退出');
}

async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(label + '超时')), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function assertProxyPortClosed() {
  await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: 9 });
    let done = false;
    const finish = error => {
      if (done) return;
      done = true;
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket.setTimeout(2000);
    socket.once('connect', () => finish(new Error('死代理前提不成立：127.0.0.1:9 有服务监听')));
    socket.once('timeout', () => finish());
    socket.once('error', () => finish());
  });
}

async function matrixA(f, cliExe) {
  const { base, work, outside, env, db } = f;
  env.M90_ELECTRON_EXE = require('electron');
  env.M90_CLI_ENTRY = path.join(root, 'out', 'cli', 'bin.js');
  const launcherDir = path.join(base, '启动 器');
  fs.mkdirSync(launcherDir, { recursive: true });
  const localCli = path.join(launcherDir, 'm90.exe');
  fs.copyFileSync(cliExe, localCli);
  async function check(name, file, args, expected, verify, cwd = work) {
    const run = launch(file, args, env, cwd);
    try {
      const code = await bounded(run.done, 30000, name);
      if (run.error) throw run.error;
      summary.A[name] = code;
      assert.equal(code, expected, name + ' 退出码 ' + code);
      assert.ok(verify(run.out.trim(), run.err.trim()), name + ' 输出不符合契约');
    } finally {
      if (!run.closed) await stop(run);
    }
  }
  await check('help', localCli, ['--help'], 0, (out, err) =>
    out.includes('m90 <command> [options]') && out.includes('-p, --print') && !err);
  await check('auth', localCli, ['auth', 'status'], 0, (out, err) =>
    out === '暂无供应商配置。' && !err);
  assert.ok(fs.existsSync(db) && fs.statSync(db).size > 0, 'CLI 未创建隔离库');
  await check('prompt', localCli, ['-p', '只读自检', '--cwd', work], 1, (out, err) =>
    !out && /供应商 \S+ 未指定模型 ID/.test(err));
  await check('vault', vaultExe, ['--self-check'], 0, (out, err) => {
    const data = JSON.parse(out);
    return data.ok === true && data.preserved === true && data.themeSelfCheck === true && !err;
  });
  await check('sandboxUsage', sandboxExe, [], 64, (out, err) =>
    !out && err.includes('usage: jsll-sandbox-exec.exe --mode'));
  const directProbe = 'console.log(JSON.stringify({cwd:process.cwd(),proxy:process.env.HTTP_PROXY||null,lowerProxy:process.env.http_proxy||null}));process.exit(23);';
  await check('sandboxDirect', sandboxExe, [
    '--mode', 'direct-job', '--cwd-b64', b64(work), '--', process.execPath, '-e', directProbe,
  ], 23, (out, err) => {
    const data = JSON.parse(out);
    return !err && path.resolve(data.cwd).toLowerCase() === path.resolve(work).toLowerCase()
      && data.proxy === proxyHttp && data.lowerProxy === proxyHttp;
  });
  const outsideTarget = path.join(outside, '越界哨兵.txt');
  let sandboxDenied = '';
  const sandboxProbe = [
    'const fs=require("node:fs"),path=require("node:path");',
    'fs.writeFileSync(path.join(process.cwd(),"内 部.txt"),"inside-ok");',
    'let denied="";try{fs.writeFileSync(process.argv[1],"escape");}catch(e){denied=e.code||"ERR";}',
    'console.log(JSON.stringify({cwd:process.cwd(),proxy:process.env.HTTP_PROXY||null,denied}));',
  ].join('');
  await check('sandboxWrite', sandboxExe, [
    '--mode', 'sandbox', '--allow-write-b64', b64(work), '--cwd-b64', b64(work),
    '--', process.execPath, '-e', sandboxProbe, outsideTarget,
  ], 0, (out, err) => {
    const data = JSON.parse(out);
    sandboxDenied = data.denied;
    return !err && path.resolve(data.cwd).toLowerCase() === path.resolve(work).toLowerCase()
      && data.proxy === proxyHttp && typeof data.denied === 'string' && data.denied.length > 0;
  });
  assert.equal(fs.readFileSync(path.join(work, '内 部.txt'), 'utf8'), 'inside-ok', '沙箱工作区写入未落盘');
  assert.ok(!fs.existsSync(outsideTarget), '沙箱外哨兵被越界写入');
  summary.sandboxDeniedCode = sandboxDenied;
  await check('openSource', process.execPath, ['scripts/check-open-source.mjs'], 0, (out, err) =>
    out.includes('[check-open-source] PASS') && out.includes('放行命中 0 处') && !err, root);
}

async function seed({ data, storage, work, db }, theme, locale) {
  const { SqliteStorage } = await import('../../out/core/sqlite-storage.js');
  const { AppSettingsStore } = await import('../../out/host/app-settings-schema.js');
  new AppSettingsStore(path.join(data, 'settings.json')).update({ theme, locale, onboardingCompleted: true });
  const store = new SqliteStorage({ dataDir: storage, requireTestMarker: true });
  let id;
  try {
    id = store.createSession({ title: '工作区核对', workspaceRoot: work }).id;
    store.createSession({ title: '待办', workspaceRoot: work });
  } finally {
    store.close();
  }
  const raw = new DatabaseSync(db);
  try {
    const insert = raw.prepare("INSERT INTO messages (id,session_id,turn_id,seq,role,content,tool_call_id,tool_name,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,'completed',?,?)");
    const rounds = [
      ['请查看工作区里的文件。', '工作区里有一份验收记录。'],
      ['记录里写了什么？', '中文路径和空格均可正常读取。'],
    ];
    fs.writeFileSync(path.join(work, '验收记录.txt'), rounds[1][1]);
    for (const [index, [question, reply]] of rounds.entries()) {
      const now = new Date().toISOString();
      const turn = 'turn-' + index;
      const tool = index ? 'read_file' : 'list_directory';
      const step = JSON.stringify({ phase: 'result', stepIndex: 1, toolName: tool,
        input: { path: index ? '验收记录.txt' : '.' }, output: index ? reply : '验收记录.txt',
        isError: false, durationMs: 12 });
      raw.prepare("INSERT INTO turns (id,session_id,seq,status,started_at,ended_at) VALUES (?,?,?,'completed',?,?)")
        .run(turn, id, index + 1, now, now);
      insert.run(turn + '-q', id, turn, 1, 'user', question, null, null, now, now);
      insert.run(turn + '-t', id, turn, 2, 'tool', step, 'call-' + index, tool, now, now);
      insert.run(turn + '-a', id, turn, 3, 'assistant', reply, null, null, now, now);
    }
    return { id, messages: rounds.flat() };
  } finally {
    raw.close();
  }
}

async function until(run, fn, label) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (run.error) throw run.error;
    if (run.closed) throw new Error(label + '前提前退出');
    const value = await fn();
    if (value) return value;
    await sleep(150);
  }
  throw new Error(label + '超时');
}

async function connect(run, result) {
  const port = await until(run, () => run.err.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1], '调试端口');
  const target = await until(run, async () => {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/json/list', {
        redirect: 'error', signal: globalThis.AbortSignal.timeout(3000),
      });
      if (!response.ok) return null;
      return (await response.json()).find(t => t.type === 'page' && t.url.startsWith('file:')
        && typeof t.webSocketDebuggerUrl === 'string');
    } catch {
      return null;
    }
  }, '主窗口');
  assert.ok(target.webSocketDebuggerUrl.startsWith('ws://127.0.0.1:' + port + '/'));
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  run.socket = socket;
  const pending = new Map();
  let seq = 0;
  socket.onmessage = ({ data }) => {
    const { id, method, params, result: response, error } = JSON.parse(data);
    if (method === 'Runtime.exceptionThrown' || (method === 'Runtime.consoleAPICalled' && params.type === 'error')
      || (method === 'Log.entryAdded' && params.entry.level === 'error')) result.consoleErrors++;
    const task = pending.get(id);
    if (task) {
      pending.delete(id);
      if (error) task.reject(new Error(error.message));
      else task.resolve(response);
    }
  };
  socket.onclose = () => {
    for (const task of pending.values()) task.reject(new Error('窗口断开'));
    pending.clear();
  };
  await bounded(new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error('调试连接失败'));
  }), 5000, '调试连接');
  const send = (method, params = {}) => bounded(new Promise((resolve, reject) => {
    pending.set(++seq, { resolve, reject });
    socket.send(JSON.stringify({ id: seq, method, params }));
  }), 8000, method);
  await send('Runtime.enable');
  await send('Log.enable');
  const evaluate = async expression => {
    const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert.ok(!response.exceptionDetails, '页面求值失败 ' +
      (response.exceptionDetails?.exception?.description ?? response.exceptionDetails?.text ?? ''));
    return response.result.value;
  };
  return { send, evaluate };
}
async function matrixB(f, theme, locale, evidence) {
  const { id, messages } = await seed(f, theme, locale);
  const result = { theme, locale, consoleErrors: 0, viewports: [], screenshots: [] };
  summary.B.push(result);
  const run = launch(require('electron'), [root, '--test-mode', '--data-dir', f.data,
    '--remote-debugging-port=0', '--disable-background-networking', '--disable-renderer-backgrounding',
    '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
    '--host-resolver-rules=MAP * ~NOTFOUND', '--proxy-server=' + proxyHttp], f.env);
  const settingsLabel = theme === 'light' ? '设置' : 'Settings';
  const logLabel = theme === 'light' ? '执行过程' : 'Execution log';
  try {
    const { send, evaluate } = await connect(run, result);
    const selector = JSON.stringify('[data-session-row-id="' + id + '"]');
    for (const [width, height, name, capture] of theme === 'light'
      ? [[820, 720, 'light-zh-820', false], [1280, 780, 'light-zh', true]]
      : [[1280, 780, 'dark-en', true], [820, 720, 'dark-en-820', true]]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      await sleep(500);
      const point = await until(run, () => evaluate(`(() => {
        const row = document.querySelector(${selector});
        if (!row || !row.innerText.includes('工作区核对')) return null;
        const r = row.getBoundingClientRect();
        const x = r.x + r.width * 0.4, y = r.y + r.height / 2;
        return row.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
      })()`), name + ' 会话行');
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
      }
      await until(run, () => evaluate(`${JSON.stringify(messages)}.every(m => document.body.innerText.includes(m))`), name + ' 对话');
      await sleep(450);
      const layout = await evaluate(`(() => {
        const composer = document.querySelector('[data-composer-input]');
        const editable = composer && composer.querySelector('[contenteditable="true"], textarea');
        if (!editable) return null;
        const r = editable.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0 || r.left < -1 || r.right > innerWidth + 1
          || r.top < -1 || r.bottom > innerHeight + 1) return null;
        const x = r.left + Math.min(40, r.width / 2), y = r.top + Math.min(16, r.height / 2);
        const hit = document.elementFromPoint(x, y);
        const label = ${JSON.stringify(settingsLabel)};
        const settingsVisible = [...document.querySelectorAll('body *')].some(el => {
          if (el.textContent.trim() !== label) return false;
          const b = el.getBoundingClientRect(), s = getComputedStyle(el);
          return b.width > 0 && b.height > 0 && b.left >= -1 && b.right <= innerWidth + 1
            && b.top >= -1 && b.bottom <= innerHeight + 1
            && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05;
        });
        return { x, y, hitEditable: Boolean(hit && (hit === editable || editable.contains(hit))), settingsVisible };
      })()`);
      assert.ok(layout, name + ' 输入台编辑区不可见或超出视口');
      assert.ok(layout.hitEditable, name + ' 输入台编辑区被遮挡');
      assert.ok(layout.settingsVisible, name + ' 本地化设置入口未在视口内可见');
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send('Input.dispatchMouseEvent', { type, x: layout.x, y: layout.y, button: 'left', clickCount: 1 });
      }
      await sleep(100);
      assert.ok(await evaluate(`(() => {
        const el = document.activeElement, c = document.querySelector('[data-composer-input]');
        return Boolean(el && c && (el === c || c.contains(el)) && (el.isContentEditable || el.tagName === 'TEXTAREA'));
      })()`), name + ' 鼠标点击后输入台未聚焦');
      await evaluate('document.activeElement && document.activeElement.blur()');
      await sleep(100);
      const logCount = await evaluate(`document.body.innerText.split(${JSON.stringify(logLabel)}).length - 1`);
      assert.ok(logCount >= 2, name + ' 执行记录条数不足');
      const state = await evaluate(`({
        theme: document.documentElement.dataset.theme, lang: document.documentElement.lang,
        width: innerWidth, height: innerHeight, scroll: document.documentElement.scrollWidth
      })`);
      assert.equal(state.theme, theme);
      assert.equal(state.lang, locale);
      assert.ok(await evaluate(`document.body.innerText.includes(${JSON.stringify(settingsLabel)})`),
        name + ' 本地化文案未生效');
      assert.equal(state.width, width);
      assert.equal(state.height, height);
      assert.ok(state.scroll <= width + 1, name + ' 横向溢出');
      const entry = {
        name, width: state.width, height: state.height, scrollWidth: state.scroll,
        executionLogs: logCount, composerFocused: true, screenshot: null,
      };
      result.viewports.push(entry);
      if (!capture) continue;
      const png = Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
      assert.equal(png.readUInt32BE(16), width);
      assert.equal(png.readUInt32BE(20), height);
      const file = 'b6-mat-' + name + '.png';
      const target = path.join(evidence, file);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      assert.ok(!stat || (stat.isFile() && stat.nlink === 1));
      fs.writeFileSync(target, png);
      entry.screenshot = file;
      result.screenshots.push({ file, width, height, scrollWidth: state.scroll });
    }
  } finally {
    run.socket?.close();
    await stop(run);
    result.consoleErrors += (run.err.match(/^\[(main|renderer)\] /gm) ?? []).length;
    const db = new DatabaseSync(f.db, { readOnly: true });
    try {
      result.integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
      result.foreignKeys = db.prepare('PRAGMA foreign_key_check').all().length;
      assert.equal(result.integrity, 'ok');
      assert.equal(result.foreignKeys, 0);
      assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE session_id=? AND role='tool'").get(id).n, 2);
    } finally {
      db.close();
    }
  }
  assert.equal(result.consoleErrors, 0);
}

async function main({ cliExe }) {
  assert.equal(process.platform, 'win32', '矩阵验收仅支持 Windows');
  assert.ok(process.env.SystemRoot, '缺少 SystemRoot');
  const required = [
    [path.join(root, 'out/main/index.js'), 'out/main/index.js'],
    [cliExe, cliExe === defaultCliExe ? cli : '--cli-exe 指定的 CLI 启动器'],
    [vaultExe, vault],
    [sandboxExe, sandbox],
    [path.join(root, 'out/cli/bin.js'), 'out/cli/bin.js'],
    [path.join(root, 'out/core/sqlite-storage.js'), 'out/core/sqlite-storage.js'],
    [path.join(root, 'out/host/app-settings-schema.js'), 'out/host/app-settings-schema.js'],
  ];
  const missing = required.filter(([file]) => !fs.statSync(file, { throwIfNoEntry: false })?.isFile())
    .map(([, label]) => label);
  assert.ok(!missing.length, '缺少构建产物 ' + missing.join(', '));
  await assertProxyPortClosed();
  summary.proxyPortClosed = true;
  const token = spawnSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), ['/groups'],
    { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  if (token.error) throw token.error;
  assert.equal(token.status, 0);
  assert.match(token.stdout, /S-1-16-8192\b/, '须在非提权的普通用户环境运行');
  summary.integrityLevel = 'medium';
  const evidence = safeDirectory(root, ['evidence', 'wave-b6', 'b6-mat']);
  const tmpParent = fs.realpathSync(os.tmpdir());
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'b6-mat-'));
  const tmpReal = fs.realpathSync(tmp);
  try {
    for (const [name, action] of [
      ['九十里路 矩阵验收', f => matrixA(f, cliExe)],
      ['浅色 矩阵验收', f => matrixB(f, 'light', 'zh-CN', evidence)],
      ['深色 矩阵验收', f => matrixB(f, 'dark', 'en-US', evidence)],
    ]) {
      try {
        await action(fixture(tmp, name));
      } catch (error) {
        summary.errors.push(name + ' ' + (error instanceof Error ? error.message : String(error)));
      }
    }
  } finally {
    const stat = fs.lstatSync(tmp, { throwIfNoEntry: false });
    if (stat) {
      assert.ok(stat.isDirectory() && !stat.isSymbolicLink(), '临时目录被替换为非普通目录');
      assert.equal(path.dirname(path.resolve(tmp)), path.resolve(os.tmpdir()));
      assert.ok(path.basename(tmp).startsWith('b6-mat-'));
      assert.equal(path.dirname(tmpReal), tmpParent);
      assert.equal(fs.realpathSync(tmp), tmpReal);
      fs.rmSync(tmp, { recursive: true, maxRetries: 10, retryDelay: 150 });
    }
    summary.cleaned = !fs.existsSync(tmp);
    assert.ok(summary.cleaned);
  }
}

try {
  await main(parseArgs(process.argv.slice(2)));
} catch (error) {
  summary.errors.push(error instanceof Error ? error.message : String(error));
}
summary.passed = !summary.errors.length;
console.log(JSON.stringify(summary));
if (!summary.passed) process.exitCode = 1;
