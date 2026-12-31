// 真机验收：同一会话两轮收发、消息操作条、点赞与撤回、按首轮锚点分叉。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { safeDirectory } from '../quality/engine.mjs';
import { isRunId } from './suite-runtime.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const supervised = args.length === 1 && args[0] === '--suite' && typeof process.send === 'function';
const packet = process.env.JSL_ACCEPTANCE_PACKET ?? 'message-actions';
const theme = process.env.JSL_THEME ?? 'light';
const parts = packet.split(/[\\/]/);
if ((args.length && !supervised) || !['light', 'dark'].includes(theme) ||
    (supervised ? !isRunId(parts[2]) || packet !== 'quality/candidates/' + parts[2] + '/message-actions/' + theme
      : parts[0].toLowerCase() === 'quality')) {
  console.error('[message-actions] 场景参数无效，--suite 仅供调度器使用');
  process.exit(2);
}
const require = createRequire(path.join(rootDir, 'package.json'));
const executable = require('electron');
let port;
const evidenceDir = safeDirectory(rootDir, ['evidence', ...parts]);
const evidencePrefix = packet === 'ds-4' ? `${theme}-` : '';
const tmp = supervised ? os.tmpdir() : fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-actions-'));
const dataDir = path.join(tmp, 'data');
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'message-actions\n');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const prompts = ['你好', '请继续'];
const replies = ['这是第一条回复。', '这是第二条回复。'];
let turns = 0;
const server = http.createServer((req, res) => {
  let body = '';
  // 分块到达的多字节汉字必须跨块解码。
  req.setEncoding('utf8');
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      payload = {};
    }
    const model = payload.model ?? 'fake-model';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta, finish) =>
      `data: ${JSON.stringify({
        id: 'x',
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta, finish_reason: finish ?? null }],
      })}\n\n`;
    const lastUser = Array.isArray(payload.messages) && payload.messages.findLast(m => m.role === 'user');
    const reply = payload.stream === true && turns < prompts.length && lastUser?.content === prompts[turns]
      ? replies[turns++] : '非对话请求。';
    res.write(chunk({ role: 'assistant', content: reply }));
    res.write(chunk({}, 'stop'));
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const providerPort = server.address().port;

const child = spawn(
  executable,
  [rootDir, '--test-mode', '--data-dir', dataDir, '--remote-debugging-port=0', '--disable-background-networking',
    '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
  { cwd: rootDir, stdio: ['ignore', 'ignore', 'pipe'] },
);
let consoleErrors = 0;
let diagnostic = '';
child.stderr.setEncoding('utf8');
child.stderr.on('data', text => {
  diagnostic = (diagnostic + text).slice(-4096);
  const match = diagnostic.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
  if (match && !port) {
    port = Number(match[1]);
    if (supervised) process.send({ pid: child.pid, ports: [providerPort, port] });
  }
  if (/^\[(main|renderer)\] /m.test(text)) consoleErrors++;
});
const exited = new Promise(resolve => {
  child.once('exit', code => resolve(code));
  child.once('error', () => resolve(null));
});
const hardStop = setTimeout(() => {
  console.error('验收超时');
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  try {
    server.close();
  } catch {
    /* ignore */
  }
  process.exit(2);
}, 120_000);
if (supervised) clearTimeout(hardStop);
else hardStop.unref();

async function getTarget() {
  for (let i = 0; i < 240; i += 1) {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) throw new Error('桌面提前退出');
    if (!port) { await sleep(150); continue; }
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find(t => t.type === 'page' && t.url.startsWith('file:') &&
        t.webSocketDebuggerUrl?.startsWith(`ws://127.0.0.1:${port}/`));
      if (page) return page;
    } catch {
      /* wait */
    }
    await sleep(150);
  }
  throw new Error('CDP 目标未出现');
}
let ws;
let id = 0;
const pending = new Map();
async function connect() {
  const target = await getTarget();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown' ||
        (m.method === 'Runtime.consoleAPICalled' && m.params?.type === 'error')) consoleErrors++;
    const w = pending.get(m.id);
    if (!w) return;
    pending.delete(m.id);
    if (m.error) w.reject(new Error(m.error.message));
    else w.resolve(m.result);
  };
  ws.onclose = () => {
    for (const waiter of pending.values()) waiter.reject(new Error('桌面连接断开'));
    pending.clear();
  };
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
}
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const callId = ++id;
    pending.set(callId, { resolve, reject });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error('桌面表达式执行失败：' + r.exceptionDetails.text);
  return r.result?.value;
};
const clickAt = async (x, y) => {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
};
const centerOf = (selector, pattern = null) =>
  evaluate(`(() => {
    const list = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const el = ${pattern ? `list.find((n) => new RegExp(${JSON.stringify(pattern)}).test(n.getAttribute('aria-label') || n.textContent || ''))` : 'list[0]'};
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
const shot = async (name) => {
  const res = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidenceDir, `${evidencePrefix}${name}`), Buffer.from(res.data, 'base64'));
};
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

try {
  await connect();
  await send('Runtime.enable');
  await send('Page.bringToFront');
  await sleep(1500);

  const prepared = await evaluate(`(async () => {
    try {
      await window.jiushililu.saveProviderConfig({
        id: 'fake-openai', name: '本地', protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:${providerPort}', defaultModelId: 'fake-model',
      });
      await window.jiushililu.setProviderKey({ providerId: 'fake-openai', apiKey: 'sk-x' });
      await window.jiushililu.updateSettings({ defaultProviderId: 'fake-openai', defaultModelId: 'fake-model',
        theme: ${JSON.stringify(theme)}, locale: 'zh-CN', onboardingCompleted: true });
      const session = await window.jiushililu.createSession({
        title: '操作条验收', workspaceRoot: ${JSON.stringify(workspace)}, permissionMode: 'ask',
      });
      return { ok: true, sessionId: session.id };
    } catch (e) {
      return { ok: false, message: e?.message };
    }
  })()`);
  check('准备供应商与会话', prepared?.ok === true, JSON.stringify(prepared).slice(0, 140));
  const sessionId = prepared?.sessionId ?? '';

  await send('Page.reload', { ignoreCache: true });
  await sleep(3000);
  const entry = await centerOf('button, [role="button"], a, div', '^操作条验收$');
  if (entry) await clickAt(entry.x, entry.y);
  await sleep(1200);

  let completed = 0;
  for (const [index, text] of prompts.entries()) {
    const box = await centerOf('[data-composer-input] [contenteditable="true"]');
    if (!box) break;
    await clickAt(box.x, box.y);
    await send('Input.insertText', { text });
    await sleep(350);
    const submit = await centerOf('[data-composer-input] [aria-label="发送消息"]:not(:disabled)');
    if (!submit) break;
    await clickAt(submit.x, submit.y);
    let state;
    for (let i = 0; i < 120; i++) {
      state = await evaluate(`(async () => {
        const detail = await window.jiushililu.getSession(${JSON.stringify(sessionId)});
        const reply = ${JSON.stringify(replies[index])};
        return {
          complete: detail.turns[${index}]?.status === 'completed',
          persisted: detail.messages.some(m => m.role === 'assistant' && m.content === reply),
          visible: document.body.innerText.includes(reply),
          themed: document.documentElement.dataset.theme === ${JSON.stringify(theme)},
          actions: document.querySelectorAll('[aria-label="复制这条回复"]').length === ${index + 1},
        };
      })()`);
      if (state && Object.values(state).every(value => value === true)) { completed++; break; }
      await sleep(150);
    }
    if (completed !== index + 1) { console.error('未完成第', index + 1, '轮', state); break; }
  }
  check('同一会话连续两轮收发', completed === 2 && turns === 2, JSON.stringify({ completed, turns }));
  const actionCount = await evaluate(`document.querySelectorAll('[aria-label="复制这条回复"]').length`);
  check('回复下方出现操作条', actionCount === 2);
  const timeText = await evaluate(`(() => {
    const bar = document.querySelector('[aria-label="复制这条回复"]')?.parentElement;
    return bar ? bar.innerText.trim() : '';
  })()`);
  check('操作条带时间戳', /\d{2}:\d{2}/.test(timeText), timeText.replace(/\s+/g, ' '));
  await shot('01-actions-visible.png');

  // 点赞
  const likeBtn = await centerOf('[aria-label]', '这条回复有帮助');
  if (likeBtn) await clickAt(likeBtn.x, likeBtn.y);
  await sleep(900);
  const liked = await evaluate(`(async () => {
    const detail = await window.jiushililu.getSession(${JSON.stringify(sessionId)});
    const values = Object.values(detail.messageFeedback || {});
    return { feedback: values, buttonActive: !!document.querySelector('[aria-label="取消点赞"]') };
  })()`);
  check('点赞写入并反映在界面', liked?.feedback?.includes('like') === true && liked?.buttonActive === true, JSON.stringify(liked));
  await shot('02-liked.png');

  // 再点一次撤销
  const cancelLike = await centerOf('[aria-label]', '取消点赞');
  if (cancelLike) await clickAt(cancelLike.x, cancelLike.y);
  await sleep(900);
  const unliked = await evaluate(`(async () => {
    const detail = await window.jiushililu.getSession(${JSON.stringify(sessionId)});
    return { feedback: Object.values(detail.messageFeedback || {}) };
  })()`);
  check('再点一次撤销点赞', !!cancelLike && unliked?.feedback?.length === 0, JSON.stringify(unliked));

  // 分叉
  const forkBtn = await centerOf('[aria-label]', '从这里分叉');
  check('操作条提供分叉入口', forkBtn !== null);
  if (forkBtn) await clickAt(forkBtn.x, forkBtn.y);
  await sleep(2500);
  const forkState = await evaluate(`(async () => {
    const list = await window.jiushililu.listSessions(null);
    const forked = list.filter((s) => s.title.includes('分叉'));
    if (forked.length === 0) return { found: false, titles: list.map((s) => s.title) };
    const detail = await window.jiushililu.getSession(forked[0].id);
    return {
      found: true,
      title: forked[0].title,
      parentSessionId: forked[0].parentSessionId,
      messageCount: detail.messages.length,
      contents: detail.messages.map((m) => m.content),
    };
  })()`);
  check('分叉生成新会话', forkState?.found === true, JSON.stringify(forkState).slice(0, 200));
  check(
    '分叉会话带血缘且内容复制到锚点',
    forkState?.parentSessionId === sessionId && forkState?.messageCount === 2 &&
      forkState.contents[0] === prompts[0] && forkState.contents[1] === replies[0],
    JSON.stringify(forkState).slice(0, 200),
  );
  await shot('03-forked.png');

  const failed = results.filter((r) => !r.ok).length;
  const passed = failed === 0 && consoleErrors === 0;
  fs.writeFileSync(
    path.join(evidenceDir, packet === 'ds-4' ? `${theme}-result.json` : 'result.json'),
    JSON.stringify({ packet, theme, results, sessionId, turns, passed, partial: false, skipped: 0, failed, consoleErrors }, null, 2),
  );
  console.log(`\n${failed} 项失败，控制台错误 ${consoleErrors} 项`);
  process.exitCode = passed ? 0 : 1;
} finally {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: ++id, method: 'Browser.close' }));
  const status = await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 10000).unref())]);
  if (status !== 0 || consoleErrors) {
    if (status === undefined) child.kill();
    console.error('桌面收尾异常，退出码', status, '控制台错误', consoleErrors);
    process.exitCode = 1;
  }
  ws?.close();
  server.close();
  server.closeAllConnections();
  clearTimeout(hardStop);
  if (!supervised) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 });
}
