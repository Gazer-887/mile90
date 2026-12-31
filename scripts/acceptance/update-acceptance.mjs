import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { safeDirectory } from '../quality/engine.mjs';
import { isRunId } from './suite-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const packet = process.env.JSL_ACCEPTANCE_PACKET ?? '';
const run = packet.split('/')[2];
const tmp = os.tmpdir();
assert.ok(
  process.send &&
    process.argv.length === 3 &&
    process.argv[2] === '--suite' &&
    isRunId(run) &&
    packet === 'quality/candidates/' + run + '/update/sequence' &&
    process.env.JSL_THEME === 'sequence' &&
    !('UPDATE_ACCEPT_RECOVERY_ONLY' in process.env) &&
    !('JSLL_ACCEPTANCE_APP' in process.env) &&
    path.basename(tmp).startsWith('jsll-suite-') &&
    process.env.USERPROFILE === path.join(tmp, 'profile'),
  '更新验收只允许调度器隔离运行',
);
const folder = safeDirectory(root, ['evidence', ...packet.split('/')]);
const require = createRequire(import.meta.url);
const executable = require('electron');
const version = require('../../package.json').version;
const target = Number(version.split('.')[0]) + 1 + '.0.0';
const dataDir = path.join(tmp, 'data');
const workspace = path.join(tmp, 'workspace');
const receipts = path.join(tmp, 'receipts');
const updates = path.join(dataDir, 'storage', 'updates');
const stateFile = path.join(updates, 'update-install-state.json');
const installer = path.join(updates, 'jiushililu-' + target + '-setup.exe');
const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
for (const dir of [workspace, receipts, dataDir, path.join(dataDir, 'storage')]) fs.mkdirSync(dir);
for (const dir of [dataDir, path.join(dataDir, 'storage')])
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), packet);
const fixture = path.join(tmp, 'fixture.exe');
execFileSync(
  path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
  [
    '/nologo',
    '/target:winexe',
    '/out:' + fixture,
    path.join(root, 'tests/fixtures/update-launch-receipt.cs'),
  ],
  { windowsHide: true },
);
const payload = fs.readFileSync(fixture);
const packageHash = hash(payload);
const tls = createTlsFixture(tmp);
const requests = [];
let manifest, pendingReply;
const stages = [];
const server = https.createServer(
  { key: fs.readFileSync(tls.keyPath), cert: fs.readFileSync(tls.certPath) },
  (req, res) => {
    requests.push(req.url);
    if (stages.length || req.headers.range) return res.writeHead(400).end();
    if (req.url === '/latest.json') return res.end(JSON.stringify(manifest));
    if (req.url !== '/setup.exe') return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Length': payload.length });
    if (requests.length === 2) res.write(payload.subarray(0, Math.floor(payload.length / 2)));
    else res.end(payload);
  },
);
const model = http.createServer((req, res) => {
  req.setEncoding('utf8');
  let body = '';
  req.on('data', (part) => {
    body += part;
  });
  req.on('end', () => {
    const input = JSON.parse(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta, finish_reason = null) =>
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'local',
            object: 'chat.completion.chunk',
            model: input.model,
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          '\n\n',
      );
    chunk({ role: 'assistant', content: '本地回复' });
    const finish = () => {
      chunk({}, 'stop');
      res.end('data: [DONE]\n\n');
    };
    if (input.stream && input.messages?.at(-1)?.content === '忙时检查') pendingReply = finish;
    else finish();
  });
});
async function waitFor(fn, label, timeout = 30000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`等待超时：${label}`);
}

function resolveOpenSSL() {
  const located = spawnSync('where.exe', ['openssl'], { encoding: 'utf8' });
  const candidates = located.status === 0 ? located.stdout.split(/\r?\n/).filter(Boolean) : [];
  for (const command of candidates) {
    const dir = path.dirname(command);
    const configs = [
      path.resolve(dir, '..', '..', 'etc', 'ssl', 'openssl.cnf'),
      path.resolve(dir, '..', 'ssl', 'openssl.cnf'),
    ];
    const config = configs.find((candidate) => fs.existsSync(candidate));
    if (config) return { command, config };
  }
  throw new Error('未找到带可用配置的 OpenSSL');
}

function createTlsFixture(dir) {
  const openSSL = resolveOpenSSL();
  const keyPath = path.join(dir, 'server-key.pem');
  const certPath = path.join(dir, 'server-cert.pem');
  const result = spawnSync(
    openSSL.command,
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-config',
      openSSL.config,
    ],
    { encoding: 'utf8', env: { ...process.env, OPENSSL_CONF: openSSL.config } },
  );
  assert.equal(result.status, 0, result.stderr);
  return { keyPath, certPath };
}

async function connectCdp(port) {
  const target = await waitFor(
    async () => {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return list.find(
          (item) =>
            item.type === 'page' &&
            item.url.startsWith('file:') &&
            item.webSocketDebuggerUrl?.startsWith(`ws://127.0.0.1:${port}/`),
        );
      } catch {
        return null;
      }
    },
    '渲染窗口',
    40000,
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  let seq = 0;
  const pending = new Map();
  const consoleErrors = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(message.params.args.map((arg) => arg.value ?? arg.description ?? '').join(' '));
    }
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(message.params.exceptionDetails.exception?.description ?? 'runtime exception');
    }
    const task = pending.get(message.id);
    if (!task) return;
    clearTimeout(task.timer);
    pending.delete(message.id);
    if (message.error) task.reject(new Error(JSON.stringify(message.error)));
    else task.resolve(message.result);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP 超时：${method}`));
      }, 15000);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ?? JSON.stringify(result.exceptionDetails),
      );
    }
    return result.result?.value;
  };
  await send('Runtime.enable');
  await send('Page.enable');
  return { ws, send, evaluate, consoleErrors };
}

function launches() {
  return fs
    .readdirSync(receipts)
    .filter((name) => name.endsWith('.receipt'))
    .map((name) => {
      const [packet, nonce, pid, hash] = fs.readFileSync(path.join(receipts, name), 'utf8').split('|');
      return { packet, nonce, pid: Number(pid), hash };
    });
}

let sessionId;
let consoleErrors = 0;
async function phase(theme) {
  const dark = theme === 'dark';
  const nonce = crypto.randomUUID();
  const checks = [];
  const before = dark ? hash(fs.readFileSync(stateFile)) : null;
  if (dark) assert.equal(before, stages[0].after);
  const start = requests.length;
  const child = spawn(
    executable,
    [
      root,
      '--test-mode',
      '--data-dir',
      dataDir,
      '--remote-debugging-port=0',
      '--disable-background-networking',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
    ],
    {
      env: {
        ...process.env,
        JSL_PHASE: nonce,
        JSL_RECEIPTS: receipts,
        NODE_EXTRA_CA_CERTS: tls.certPath,
        JIUSHILILU_TEST_UPDATE_SIGNER_PUBLIC_KEY: fs.readFileSync(path.join(tmp, 'public.pem'), 'utf8'),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (text) => {
    stderr += text;
  });
  const exited = new Promise((resolve) => {
    child.once('exit', (code) => resolve({ code }));
    child.once('error', () => resolve({ code: null }));
  });
  let cdp;
  try {
    const port = await waitFor(() => {
      assert.equal(child.exitCode, null, '应用提前退出');
      return Number(stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//)?.[1]);
    }, '调试端口');
    process.send({ pid: child.pid, ports: [port] });
    cdp = await connectCdp(port);
    const { send, evaluate } = cdp;
    await send('Page.bringToFront');
    const until = (expr, label) => waitFor(() => evaluate(expr), label);
    const locate = (selector, text = '') =>
      until(
        `(async () => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find(n =>
        !n.disabled && n.getClientRects().length && (!${JSON.stringify(text)} ||
        [n.getAttribute('aria-label'), n.innerText?.trim(), n.querySelector(':scope > span')?.textContent.trim()].includes(${JSON.stringify(text)})));
      if (!el) return null;
      el.scrollIntoView({block:'center',behavior:'instant'});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rect = el.getBoundingClientRect();
      const x = rect.left + rect.width/2, y = rect.top + rect.height/2;
      return rect.top >= 0 && rect.bottom <= innerHeight && el.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
    })()`,
        text || selector,
      );
    const click = async (text, selector = 'button') => {
      const coords = await locate(selector, text);
      for (const type of ['mousePressed', 'mouseReleased'])
        await send('Input.dispatchMouseEvent', { type, ...coords, button: 'left', clickCount: 1 });
    };
    const ready = 'Boolean(window.jiushililu && document.querySelector(".workspace-canvas"))';
    await until(ready, '应用载入');
    if (!dark) {
      sessionId = await evaluate(`(async () => {
        const bridge = window.jiushililu;
        await bridge.saveProviderConfig({ id:'local', name:'本地', protocol:'openai-compatible',
          baseUrl:'http://127.0.0.1:${model.address().port}', defaultModelId:'fake-model' });
        await bridge.setProviderKey({providerId:'local',apiKey:'fixture'});
        await bridge.updateSettings({defaultProviderId:'local',defaultModelId:'fake-model', theme:'light',
          locale:'zh-CN', onboardingCompleted:true, autoDownloadUpdate:false,
          updateFeedUrl:'https://127.0.0.1:${server.address().port}/latest.json'});
        return (await bridge.createSession({title:'更新验收', workspaceRoot:${JSON.stringify(workspace)},permissionMode:'ask'})).id;
      })()`);
      await send('Page.reload', { ignoreCache: true });
      await until(ready, '准备完成');
    }
    await until('document.documentElement.dataset.theme === ' + JSON.stringify(theme), '实际主题');
    const settings = async () => {
      await click('设置');
      await until('!!document.querySelector("[aria-label=设置][role=dialog] > main")', '设置弹窗');
    };
    await settings();
    const install = '重启并安装';
    const status = () => evaluate('window.jiushililu.updaterGetStatus()');
    if (!dark) {
      await click('检查更新');
      await click('下载更新');
      await until(
        'Number(document.querySelector("[role=progressbar]")?.getAttribute("aria-valuenow")) > 0',
        '下载进度',
      );
      assert.ok(fs.readdirSync(updates).some((f) => f.endsWith('.part')));
      checks.push('progress');
      await click('取消');
      await locate('button', '重试');
      assert.deepEqual(fs.readdirSync(updates), []);
      checks.push('cancel');
      await click('重试');
      await locate('button', install);
      assert.equal(hash(fs.readFileSync(installer)), packageHash);
      checks.push('retry');
      for (const type of ['keyDown', 'keyUp'])
        await send('Input.dispatchKeyEvent', {
          type,
          key: 'Escape',
          code: 'Escape',
          windowsVirtualKeyCode: 27,
        });
      await click('更新验收', 'button, [role=button], a, div');
      await click('', '[data-composer-input] [contenteditable=true]');
      await send('Input.insertText', { text: '忙时检查' });
      await click('发送消息', '[data-composer-input] [aria-label=发送消息]');
      const turn = async () =>
        (await evaluate('window.jiushililu.getSession(' + JSON.stringify(sessionId) + ')')).turns.at(-1)
          ?.status;
      await waitFor(async () => pendingReply && (await turn()) === 'running', '任务运行');
      await settings();
      await click(install);
      await click('稍后再说');
      assert.equal(await turn(), 'running');
      assert.equal(launches().length, 0);
      assert.ok(!fs.existsSync(stateFile));
      pendingReply();
      await waitFor(async () => (await turn()) === 'completed', '任务完成');
      checks.push('busy');
    } else {
      const current = await status();
      assert.equal(current.state, 'downloaded');
      assert.equal(current.installState, 'interrupted');
      assert.equal(current.feedUrl, null);
      await until('document.body.innerText.includes("未完成，可以重试")', '恢复提示');
      checks.push('interrupted');
    }
    await locate('button', install);
    await until(
      `[...document.querySelectorAll('[role=status]')].some(el => {
      const r=el.getBoundingClientRect();
      return el.innerText.includes('${target}') && r.top>=0 && r.bottom<=innerHeight && el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
    })`,
      '更新卡可见',
    );
    // 设置面板有 180ms 淡入，截图前必须等过渡结束，否则工作区会透过半透明面板留在证据里。
    await until(
      `(() => {
        const panel = document.querySelector('[aria-label=设置][role=dialog]');
        return !!panel && getComputedStyle(panel).opacity === '1' &&
          panel.getAnimations().every((animation) => animation.playState !== 'running');
      })()`,
      '设置面板过渡结束',
    );
    const image = Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
    fs.writeFileSync(path.join(folder, theme + '.png'), image, { flag: 'wx' });
    assert.equal(launches().length, stages.length);
    assert.ok(!launches().some((r) => r.nonce === nonce));
    assert.equal(hash(fs.readFileSync(installer)), packageHash);
    await click(install);
    const { code } = await exited;
    assert.equal(code, 0);
    const receipt = await waitFor(() => launches().find((r) => r.nonce === nonce), '测试程序独立启动');
    process.send({ pid: receipt.pid, ports: [] });
    await waitFor(() => {
      try {
        process.kill(receipt.pid, 0);
        return false;
      } catch (e) {
        return e.code === 'ESRCH';
      }
    }, '测试程序退出');
    const state = read(stateFile);
    assert.equal(state.phase, 'launched');
    assert.deepEqual(state.manifest, manifest);
    assert.equal(state.sha256, packageHash);
    assert.equal(hash(fs.readFileSync(installer)), packageHash);
    checks.push('launch');
    consoleErrors +=
      cdp.consoleErrors.length +
      stderr.split(/\r?\n/).filter((line) => /^\[(main|renderer)\] /.test(line)).length;
    stages.push({
      passed: true,
      theme,
      nonce,
      pid: child.pid,
      checks,
      requests: requests.slice(start),
      exitCode: code,
      before,
      after: hash(fs.readFileSync(stateFile)),
      screenshot: hash(image),
      packageHash,
      manifestHash: hash(JSON.stringify(manifest)),
      launches: [receipt],
    });
    console.log(theme, checks.join(' '));
  } catch (error) {
    fs.writeFileSync(
      path.join(folder, 'failure.json'),
      JSON.stringify({ theme, checks, requests, reason: error.message }),
      { flag: 'wx' },
    );
    console.error(theme, checks, requests, error.message);
    if (cdp?.ws.readyState === 1) {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(folder, 'failure.png'), Buffer.from(shot.data, 'base64'));
    }
    throw error;
  } finally {
    cdp?.ws.close();
    if (child.exitCode === null && !child.signalCode) child.kill();
    await exited;
  }
}
try {
  for (const service of [server, model])
    await new Promise((resolve, reject) => service.once('error', reject).listen(0, '127.0.0.1', resolve));
  process.send({ pid: process.pid, ports: [server.address().port, model.address().port] });
  const output = path.join(tmp, 'manifest.json');
  execFileSync(process.execPath, [
    'scripts/build/gen-update-manifest.mjs',
    '--fixture',
    '--artifact',
    fixture,
    '--output',
    output,
    '--public-key-out',
    path.join(tmp, 'public.pem'),
    '--version',
    target,
    '--url',
    'https://127.0.0.1:' + server.address().port + '/setup.exe',
  ]);
  manifest = read(output);
  assert.equal(manifest.sha256, packageHash);
  await phase('light');
  const settings = path.join(dataDir, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ ...read(settings), theme: 'dark', updateFeedUrl: null }));
  await phase('dark');
  assert.deepEqual(requests, ['/latest.json', '/setup.exe', '/setup.exe']);
  assert.equal(fs.readdirSync(receipts).length, 2);
  assert.equal(launches().length, 2);
  fs.writeFileSync(
    path.join(folder, 'result.json'),
    JSON.stringify(
      {
        passed: consoleErrors === 0,
        partial: false,
        failed: consoleErrors,
        skipped: 0,
        packet,
        consoleErrors,
        stages,
        packageHash,
        manifestHash: hash(JSON.stringify(manifest)),
      },
      null,
      2,
    ),
    { flag: 'wx' },
  );
} finally {
  for (const service of [server, model]) {
    service.close();
    service.closeAllConnections();
  }
}
