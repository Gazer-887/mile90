// 真机验收：运行态发送入口（T-3）与 smart 只读命令白名单（T-1）。
// 独立脚本、独立实例：这两条都依赖「会话刚建立」的干净状态，混在长链路里会被前序步骤污染。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(rootDir, 'package.json'));
const executable = require('electron');
const port = 9395;
const evidenceDir = path.join(rootDir, 'evidence', 'running-and-smart');
fs.mkdirSync(evidenceDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-runsmart-'));
const dataDir = path.join(tmp, 'data');
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'runsmart\n');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let mode = 'slow'; // slow | ok | tool
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      payload = {};
    }
    const model = payload.model ?? 'fake-model';
    const chunk = (delta, finish) =>
      `data: ${JSON.stringify({
        id: 'x',
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta, finish_reason: finish ?? null }],
      })}\n\n`;

    if (mode === 'slow') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(chunk({ role: 'assistant', content: '处理中' }));
      req.on('close', () => {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      });
      return;
    }

    if (mode === 'tool') {
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const sawTool = messages.some((m) => m.role === 'tool' || m.tool_call_id);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (!sawTool) {
        res.write(
          chunk({
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_cmd_1',
                type: 'function',
                function: { name: 'run_command', arguments: JSON.stringify({ command: 'pwd' }) },
              },
            ],
          }),
        );
        res.write(chunk({}, 'tool_calls'));
      } else {
        res.write(chunk({ role: 'assistant', content: '命令已执行。' }));
        res.write(chunk({}, 'stop'));
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(chunk({ role: 'assistant', content: '收到。' }));
    res.write(chunk({}, 'stop'));
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const providerPort = server.address().port;

const child = spawn(
  executable,
  [rootDir, '--test-mode', '--data-dir', dataDir, `--remote-debugging-port=${port}`],
  { cwd: rootDir, stdio: 'ignore' },
);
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
}, 150_000);
hardStop.unref?.();

async function getTarget() {
  for (let i = 0; i < 240; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
      if (page) return page;
    } catch {
      /* wait */
    }
    await sleep(150);
  }
  throw new Error('CDP 目标未出现');
}
const target = await getTarget();
const ws = new WebSocket(target.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  const w = pending.get(m.id);
  if (!w) return;
  pending.delete(m.id);
  if (m.error) w.reject(new Error(m.error.message));
  else w.resolve(m.result);
};
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = rej;
});
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const callId = ++id;
    pending.set(callId, { resolve, reject });
    ws.send(JSON.stringify({ id: callId, method, params }));
  });
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return r.result?.value;
};
const clickAt = async (x, y) => {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
};
const centerOf = (selector, pattern = null) =>
  evaluate(`(() => {
    const list = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const el = ${pattern ? `list.find((n) => new RegExp(${JSON.stringify(pattern)}).test((n.getAttribute('aria-label') || '') + (n.textContent || '')))` : 'list[0]'};
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return null;
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
const typeText = async (text) => {
  for (const ch of text) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
    await sleep(20);
  }
};
const shot = async (name) => {
  const res = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(evidenceDir, name), Buffer.from(res.data, 'base64'));
};
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

try {
  await send('Runtime.enable');
  await sleep(1500);

  const prepared = await evaluate(`(async () => {
    await window.jiushililu.saveProviderConfig({
      id: 'fake-openai', name: '本地', protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:${providerPort}', defaultModelId: 'fake-model',
    });
    await window.jiushililu.setProviderKey({ providerId: 'fake-openai', apiKey: 'sk-x' });
    await window.jiushililu.updateSettings({ defaultProviderId: 'fake-openai', defaultModelId: 'fake-model' });
    const s = await window.jiushililu.createSession({
      title: '运行态与白名单', workspaceRoot: ${JSON.stringify(workspace)}, permissionMode: 'ask',
    });
    return s.id;
  })()`);
  check('准备环境', Boolean(prepared));

  await send('Page.reload', { ignoreCache: true });
  await sleep(3500);
  const entry = await centerOf('button, [role="button"], a, div', '^运行态与白名单$');
  if (entry) await clickAt(entry.x, entry.y);
  await sleep(1800);
  check('进入会话', entry !== null);

  const box = await evaluate(`(() => {
    const main = document.querySelector('main') || document.body;
    const b = main.querySelector('[data-placeholder] [contenteditable="true"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.left + 30, y: r.top + 15 };
  })()`);

  // ---------- T-3：运行态发送入口 ----------
  if (box) await clickAt(box.x, box.y);
  await sleep(300);
  await typeText('触发运行态');
  await sleep(400);
  const sendBtn = await centerOf('[aria-label]', '发送消息');
  if (sendBtn) await clickAt(sendBtn.x, sendBtn.y);
  let running = false;
  for (let i = 0; i < 80; i += 1) {
    running = await evaluate(`(() => {
      const main = document.querySelector('main') || document.body;
      return [...main.querySelectorAll('button')].some(
        (b) => /停止生成/.test(b.getAttribute('aria-label') || ''),
      );
    })()`);
    if (running) break;
    await sleep(150);
  }
  check('发送后进入运行态', running === true);

  const controls = await evaluate(`(() => {
    const main = document.querySelector('main') || document.body;
    const buttons = [...main.querySelectorAll('button')];
    return {
      injectText: buttons.filter((b) => (b.textContent || '').trim() === '插话').length,
      hasStop: buttons.some((b) => /停止生成/.test(b.getAttribute('aria-label') || '')),
      queueLabel: buttons
        .map((b) => b.getAttribute('aria-label') || '')
        .find((l) => /排队发送|输入内容后可排队/.test(l)) || null,
      noInjectIcon: buttons.every((b) => (b.getAttribute('aria-label') || '') !== '插话（模型下一步调工具时带上）'),
    };
  })()`);
  check('运行中有文字「插话」入口（T-3）', controls?.injectText === 1, JSON.stringify(controls));
  check('运行中有停止生成', controls?.hasStop === true);
  check('运行中有排队主发送键（不是两个图标并排）', controls?.queueLabel !== null, controls?.queueLabel ?? '');
  await shot('01-running-controls.png');

  // 运行中点「插话」，应提示已插话
  const injectBtn = await centerOf('button', '^插话$');
  if (injectBtn) {
    await clickAt(injectBtn.x, injectBtn.y);
    await sleep(1200);
    const injectNotice = await evaluate(`(() => document.body.innerText.includes('已插话') || document.body.innerText.includes('队列'))()`);
    check('点插话有明确反馈', injectNotice === true);
  }
  const stopBtn = await centerOf('[aria-label]', '停止生成');
  if (stopBtn) await clickAt(stopBtn.x, stopBtn.y);
  await sleep(1500);

  // ---------- T-1：smart 只读命令白名单 ----------
  const permBtn = await centerOf('[aria-label]', '权限模式');
  check('权限入口可点', permBtn !== null);
  if (permBtn) await clickAt(permBtn.x, permBtn.y);
  await sleep(800);
  const smartItem = await centerOf('[role="menuitem"]', '智能审批');
  check('菜单里有「智能审批」', smartItem !== null);
  if (smartItem) await clickAt(smartItem.x, smartItem.y);
  await sleep(1200);
  const permNow = await evaluate(`(() => {
    const btn = [...document.querySelectorAll('[aria-label]')].find((n) => /权限模式/.test(n.getAttribute('aria-label') || ''));
    return btn ? btn.getAttribute('aria-label') : null;
  })()`);
  check('切到智能审批档', /智能审批/.test(permNow ?? ''), permNow ?? '');

  mode = 'tool';
  if (box) await clickAt(box.x, box.y);
  await sleep(300);
  await typeText('跑个只读命令');
  await sleep(400);
  const sendBtn2 = await centerOf('[aria-label]', '发送消息');
  if (sendBtn2) await clickAt(sendBtn2.x, sendBtn2.y);
  await sleep(5000);
  const smartState = await evaluate(`(async () => {
    const list = await window.jiushililu.listSessions(null);
    const target = list.find((s) => s.title === '运行态与白名单');
    const detail = await window.jiushililu.getSession(target.id);
    const main = document.querySelector('main') || document.body;
    return {
      permissionMode: detail.session.permissionMode,
      audits: detail.approvalAudits.map((a) => ({ tool: a.toolName, decision: a.decision, reason: a.reason })),
      waitingApproval: /等待授权|请求授权/.test(main.innerText),
      tail: main.innerText.slice(-260),
    };
  })()`);
  check('会话处于智能审批档', smartState?.permissionMode === 'smart', smartState?.permissionMode ?? '');
  check(
    '只读命令未弹审批（T-1）',
    smartState?.waitingApproval === false,
    smartState?.waitingApproval ? '仍在等待授权' : '',
  );
  check(
    '只读命令留了自动放行审计（T-1）',
    Array.isArray(smartState?.audits) &&
      smartState.audits.some(
        (a) => a.tool === 'run_command' && a.decision === 'approved' && /白名单/.test(a.reason ?? ''),
      ),
    JSON.stringify(smartState?.audits ?? []).slice(0, 220),
  );
  check(
    '命令真的执行了（模型收到结果）',
    /命令已执行|执行过程/.test(smartState?.tail ?? ''),
    (smartState?.tail ?? '').replace(/\s+/g, ' ').slice(-100),
  );
  await shot('02-smart-readonly-command.png');

  clearTimeout(hardStop);
  fs.writeFileSync(path.join(evidenceDir, 'result.json'), JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}`);
  process.exitCode = failed === 0 ? 0 : 1;
} finally {
  clearTimeout(hardStop);
  ws.close();
  child.kill();
  server.close();
  await sleep(900);
  fs.rmSync(tmp, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode ?? 0), 100);
}