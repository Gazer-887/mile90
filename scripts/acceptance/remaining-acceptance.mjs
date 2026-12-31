// 真机验收：收尾批 5 条（T-13 浏览器页签 / T-19 完全访问文案 /
// T-20 重试带附件 / T-22 发送失败保留草稿 / T-23 代码块换行）。
// 注：T-1 smart 命令白名单与 T-3 发送与插话入口由同目录 running-and-smart-acceptance.mjs 独立验收。
// 全部用真实鼠标点击与真实键入；临时数据目录。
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
const port = 9391;
const evidenceDir = path.join(rootDir, 'evidence', 'remaining-acceptance');
fs.mkdirSync(evidenceDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-remain-'));
const dataDir = path.join(tmp, 'data');
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'remaining\n');
}
fs.writeFileSync(path.join(workspace, 'sample.txt'), 'hello\nworld\n', 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 假 provider：可控失败/成功，用来验证重试与失败保留草稿。
let providerMode = 'ok'; // ok | fail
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
    if (providerMode === 'fail') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'fake upstream failure' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta, finish) =>
      `data: ${JSON.stringify({
        id: 'x',
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta, finish_reason: finish ?? null }],
      })}\n\n`;
    if (providerMode === 'tool') {
      // 先调 run_command（验证 smart 白名单），再给最终答复。
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const sawTool = messages.some((m) => m.role === 'tool' || m.tool_call_id);
      if (!sawTool) {
        res.write(
          chunk({
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call_cmd_1',
                type: 'function',
                function: {
                  name: 'run_command',
                  arguments: JSON.stringify({ command: 'pwd' }),
                },
              },
            ],
          }),
        );
        res.write(chunk({}, 'tool_calls'));
      } else {
        res.write(chunk({ role: 'assistant', content: '命令已执行。' }));
        res.write(chunk({}, 'stop'));
      }
    } else {
      res.write(
        chunk({
          role: 'assistant',
          content: '这是一段较长的代码说明，用来验证代码块换行：\n\n```js\nconst aVeryLongVariableName = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";\n```',
        }),
      );
      res.write(chunk({}, 'stop'));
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
}, 240_000);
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
const enterSession = async (title) => {
  const box = await evaluate(`(() => {
    const nodes = [...document.querySelectorAll('button, [role="button"], a, div')];
    const t = nodes.find((n) => (n.textContent || '').trim() === ${JSON.stringify(title)});
    if (!t) return null;
    const r = t.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!box) return false;
  await clickAt(box.x, box.y);
  await sleep(1500);
  return true;
};

try {
  await send('Runtime.enable');
  await sleep(1500);

  const prepared = await evaluate(`(async () => {
    try {
      await window.jiushililu.saveProviderConfig({
        id: 'fake-openai', name: '本地', protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:${providerPort}', defaultModelId: 'fake-model',
      });
      await window.jiushililu.setProviderKey({ providerId: 'fake-openai', apiKey: 'sk-x' });
      await window.jiushililu.updateSettings({
        defaultProviderId: 'fake-openai',
        defaultModelId: 'fake-model',
      });
      const session = await window.jiushililu.createSession({
        title: '剩余验收', workspaceRoot: ${JSON.stringify(workspace)}, permissionMode: 'ask',
      });
      return { ok: true, sessionId: session.id };
    } catch (e) {
      return { ok: false, message: e?.message };
    }
  })()`);
  check('准备环境', prepared?.ok === true, JSON.stringify(prepared).slice(0, 120));

  await send('Page.reload', { ignoreCache: true });
  await sleep(3500);
  await enterSession('剩余验收');

  // ---------- T-19：完全访问确认框文案 ----------
  const permBtn = await centerOf('[aria-label]', '权限模式');
  if (permBtn) await clickAt(permBtn.x, permBtn.y);
  await sleep(700);
  const fullItem = await centerOf('[role="menuitem"]', '完全访问');
  if (fullItem) await clickAt(fullItem.x, fullItem.y);
  await sleep(900);
  const confirmText = await evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')]
      .find((d) => d.innerText.includes('完全访问'));
    return dialog ? dialog.innerText : '';
  })()`);
  check('完全访问确认框打开', confirmText.length > 0, confirmText.replace(/\s+/g, ' ').slice(0, 100));
  check(
    '确认框如实描述命令可执行（T-19）',
    confirmText.includes('以当前用户身份运行命令') && !confirmText.includes('尚未开放'),
    '',
  );
  check(
    '确认框如实描述删除（T-19）',
    confirmText.includes('回收站') && !confirmText.includes('删除工具当前未开放'),
    '',
  );
  await shot('02-full-access-confirm.png');
  const cancelBtn = await centerOf('[role="dialog"] button', '取消');
  if (cancelBtn) await clickAt(cancelBtn.x, cancelBtn.y);
  await sleep(600);

  // ---------- T-22：发送失败保留草稿 ----------
  const composerBox = await evaluate(`(() => {
    const main = document.querySelector('main') || document.body;
    const b = main.querySelector('[data-placeholder] [contenteditable="true"]');
    if (!b) return null;
    const r = b.getBoundingClientRect();
    return { x: r.left + 30, y: r.top + 15 };
  })()`);
  providerMode = 'fail';
  if (composerBox) await clickAt(composerBox.x, composerBox.y);
  await sleep(300);
  await typeText('会失败的消息');
  await sleep(300);
  const sendBtn = await centerOf('[aria-label]', '发送消息');
  if (sendBtn) await clickAt(sendBtn.x, sendBtn.y);
  await sleep(2500);
  const afterFail = await evaluate(`(() => {
    const main = document.querySelector('main') || document.body;
    const box = main.querySelector('[data-placeholder] [contenteditable="true"]');
    return {
      draft: box ? box.innerText : '',
      hasError: /失败|错误|PROVIDER_ERROR/.test(main.innerText),
    };
  })()`);
  check('发送失败后草稿保留（T-22）', (afterFail?.draft ?? '').includes('会失败的消息'), JSON.stringify(afterFail).slice(0, 160));
  check('发送失败有错误提示', afterFail?.hasError === true);
  await shot('04-send-failed-keeps-draft.png');

  // ---------- T-20：重试 ----------
  const retryBtn = await centerOf('button', '^重试$');
  check('失败轮有重试入口', retryBtn !== null);
  providerMode = 'ok';
  if (retryBtn) await clickAt(retryBtn.x, retryBtn.y);
  await sleep(2500);
  const afterRetry = await evaluate(`(() => {
    const main = document.querySelector('main') || document.body;
    return { text: main.innerText.slice(-500) };
  })()`);
  check(
    '重试后拿到正常回复（T-20）',
    (afterRetry?.text ?? '').includes('较长的代码说明') || (afterRetry?.text ?? '').includes('已执行'),
    (afterRetry?.text ?? '').replace(/\s+/g, ' ').slice(-100),
  );

  // ---------- T-23：代码块换行开关 ----------
  const wrapBtn = await centerOf('[aria-label]', '自动换行');
  check('代码块有换行开关（T-23）', wrapBtn !== null);
  if (wrapBtn) {
    await clickAt(wrapBtn.x, wrapBtn.y);
    await sleep(500);
    const wrapState = await evaluate(`(() => {
      const btn = [...document.querySelectorAll('[aria-label]')]
        .find((n) => /自动换行/.test(n.getAttribute('aria-label') || ''));
      const pre = document.querySelector('pre');
      return {
        label: btn ? btn.getAttribute('aria-label') : null,
        preClass: pre ? pre.className : '',
        copyLabel: [...document.querySelectorAll('[aria-label]')]
          .some((n) => /复制代码/.test(n.getAttribute('aria-label') || '')),
      };
    })()`);
    check(
      '换行开启后 pre 用 pre-wrap 且复制仍可用',
      /关闭自动换行/.test(wrapState?.label ?? '') &&
        /whitespace-pre-wrap/.test(wrapState?.preClass ?? '') &&
        wrapState?.copyLabel === true,
      JSON.stringify(wrapState).slice(0, 200),
    );
    await shot('05-code-wrap-on.png');
  }

  // ---------- T-13：空工作台点「浏览器」能开出页签 ----------
  const workbenchBtn = await centerOf('[aria-label]', '打开工作台');
  if (workbenchBtn) await clickAt(workbenchBtn.x, workbenchBtn.y);
  await sleep(1500);
  const browserCard = await centerOf('button', '浏览器');
  check('工作台初始菜单有浏览器卡片', browserCard !== null);
  if (browserCard) await clickAt(browserCard.x, browserCard.y);
  await sleep(2000);
  const browserTab = await evaluate(`(() => {
    const body = document.body.innerText;
    return {
      hasBrowserTab: [...document.querySelectorAll('[role="tab"], button')]
        .some((n) => (n.textContent || '').trim() === '浏览器'),
      bodyHasAddressBar: /https?:\\/\\//.test(body) || body.includes('输入网址') || body.includes('地址'),
    };
  })()`);
  check('点卡片开出浏览器页签（T-13）', browserTab?.hasBrowserTab === true, JSON.stringify(browserTab));
  await shot('01-browser-tab.png');

  // 关掉浏览器页签，回到会话
  const closeBrowser = await centerOf('[aria-label]', '关闭页签|关闭浏览器');
  if (closeBrowser) await clickAt(closeBrowser.x, closeBrowser.y);
  await sleep(800);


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