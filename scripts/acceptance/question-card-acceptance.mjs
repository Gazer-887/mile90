// 真机验收：问答卡片全链路（临时数据目录 + 本地假 provider + 真实鼠标点击）。
// 关键点：必须先走真实入口进入会话，渲染层才有该会话的事件订阅；
// 发送不能 await（本轮会一直挂着等用户作答）。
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
const port = 9361;
const evidenceDir = path.join(rootDir, 'evidence', 'question-card');
fs.mkdirSync(evidenceDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-qcard-'));
const dataDir = path.join(tmp, 'data');
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'question-card\n');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 假 provider：第一次返回 ask_user_question 工具调用，收到工具结果后给最终答复。
let providerTurns = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    providerTurns += 1;
    let payload;
    try {
      payload = JSON.parse(body);
    } catch {
      payload = {};
    }
    const messages = Array.isArray(payload.messages) ? payload.messages : [];
    const sawToolResult = messages.some(
      (m) => m.role === 'tool' || m.role === 'function' || m.tool_call_id,
    );
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const model = payload.model ?? 'fake-model';
    if (!sawToolResult) {
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          model,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_ask_1',
                    type: 'function',
                    function: {
                      name: 'ask_user_question',
                      arguments: JSON.stringify({
                        questions: [
                          {
                            question: '先做哪个？',
                            header: '优先级',
                            options: [
                              { label: '问答卡片', description: '少打字，交互最直接' },
                              { label: '消息操作条', description: '复制/点赞/分叉' },
                            ],
                          },
                        ],
                      }),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        })}\n\n`,
      );
    } else {
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-2',
          object: 'chat.completion.chunk',
          model,
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '收到你的选择，继续推进。' },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-2',
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}\n\n`,
      );
    }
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
  console.error('验收超时：90 秒内未完成');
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
}, 90_000);
hardStop.unref?.();

async function getTarget() {
  for (let i = 0; i < 240; i += 1) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === 'page' && !t.url.startsWith('devtools://'));
      if (page) return page;
    } catch {
      /* not ready */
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
  const waiter = pending.get(m.id);
  if (!waiter) return;
  pending.delete(m.id);
  if (m.error) waiter.reject(new Error(m.error.message));
  else waiter.resolve(m.result);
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
  const res = await send('Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  return res.result?.value;
};
const clickAt = async (x, y) => {
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
};
const clickSelector = async (selector, index = 0) => {
  const box = await evaluate(`(() => {
    const list = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const el = list[${index}];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!box) return false;
  await clickAt(box.x, box.y);
  return true;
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

  const configured = await evaluate(`(async () => {
    try {
      await window.jiushililu.saveProviderConfig({
        id: 'fake-openai',
        name: '本地验收',
        protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:${providerPort}',
        defaultModelId: 'fake-model',
      });
      await window.jiushililu.setProviderKey({ providerId: 'fake-openai', apiKey: 'sk-test-local' });
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e?.message };
    }
  })()`);
  check('配置本地假供应商', configured?.ok === true, JSON.stringify(configured));

  const created = await evaluate(`(async () => {
    try {
      const session = await window.jiushililu.createSession({
        title: '问答验收',
        workspaceRoot: ${JSON.stringify(workspace)},
        permissionMode: 'ask',
      });
      return { ok: true, sessionId: session.id };
    } catch (e) {
      return { ok: false, message: e?.message };
    }
  })()`);
  check('新建会话', created?.ok === true, JSON.stringify(created));
  const sessionId = created?.sessionId ?? '';

  // 刷新后从左侧栏真实点击进入：渲染层只有走真实入口才会订阅该会话事件。
  await send('Page.reload', { ignoreCache: true });
  await sleep(3000);

  const clicked = await evaluate(`(() => {
    const nodes = [...document.querySelectorAll('button, [role="button"], a, div')];
    const target = nodes.find((n) => (n.textContent || '').trim() === '问答验收');
    if (!target) return { ok: false };
    const r = target.getBoundingClientRect();
    return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (clicked?.ok) await clickAt(clicked.x, clicked.y);
  check('从左侧栏进入会话', clicked?.ok === true);
  await sleep(1500);

  const sent = await evaluate(`(async () => {
    try {
      window.jiushililu.send({
        sessionId: ${JSON.stringify(sessionId)},
        text: '请先问我一个问题',
        providerId: 'fake-openai',
        modelId: 'fake-model',
      }).catch(() => undefined);
      return { ok: true };
    } catch (e) {
      return { ok: false, message: e?.message };
    }
  })()`);
  check('发送触发模型提问', sent?.ok === true, JSON.stringify(sent));

  let cardText = '';
  for (let i = 0; i < 120; i += 1) {
    cardText = await evaluate(`(() => {
      const region = document.querySelector('[aria-label="待回答的提问"]');
      return region ? region.innerText : '';
    })()`);
    if (cardText && cardText.includes('先做哪个')) break;
    await sleep(150);
  }
  check('问答卡片渲染', cardText.includes('先做哪个'), cardText.replace(/\s+/g, ' ').slice(0, 140));
  await shot('01-question-card.png');

  const optionClicked = await clickSelector('[aria-label="待回答的提问"] button[aria-pressed]');
  check('点击选项', optionClicked === true);
  await sleep(400);
  const selectedState = await evaluate(`(() => {
    const btns = [...document.querySelectorAll('[aria-label="待回答的提问"] button[aria-pressed]')];
    return btns.map((b) => ({ pressed: b.getAttribute('aria-pressed'), text: (b.innerText || '').split('\\n')[0] }));
  })()`);
  check(
    '选项进入选中态',
    Array.isArray(selectedState) && selectedState.some((s) => s.pressed === 'true'),
    JSON.stringify(selectedState),
  );
  await shot('02-option-selected.png');

  const submitBox = await evaluate(`(() => {
    const btns = [...document.querySelectorAll('[aria-label="待回答的提问"] button')];
    const btn = btns.find((b) => /提交回答|不回答，继续/.test(b.textContent || ''));
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (submitBox) await clickAt(submitBox.x, submitBox.y);
  check('点击提交', submitBox !== null);

  let cleared = false;
  let finalText = '';
  for (let i = 0; i < 120; i += 1) {
    const state = await evaluate(`(() => {
      const region = document.querySelector('[aria-label="待回答的提问"]');
      const main = document.querySelector('main') || document.body;
      return { hasCard: !!region, text: main.innerText.slice(-800) };
    })()`);
    cleared = state?.hasCard === false;
    finalText = state?.text ?? '';
    if (cleared && finalText.includes('收到你的选择')) break;
    await sleep(150);
  }
  check('提交后卡片消失', cleared);
  check('模型收到答案并继续', finalText.includes('收到你的选择'), finalText.replace(/\s+/g, ' ').slice(-120));
  await shot('03-after-answer.png');

  check(
    '答案不经用户气泡外泄',
    !finalText.includes('[genui-action]') && !finalText.includes('ask_user_question'),
  );

  fs.writeFileSync(
    path.join(evidenceDir, 'result.json'),
    JSON.stringify({ results, providerTurns }, null, 2),
  );
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（provider 调用 ${providerTurns} 次）`);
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