// 真机验收：侧边对话进工作台页签（T-12）。
// 覆盖：点头部入口 → 工作台打开并出现「侧边对话」页签 → 面板内可发消息 → 不再是浮层。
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
const port = 9373;
const packet = process.env.JSL_ACCEPTANCE_PACKET ?? 'side-chat-tab';
const theme = process.env.JSL_THEME ?? 'light';
const evidenceDir = path.join(rootDir, 'evidence', packet);
const evidencePrefix = packet === 'ds-4' ? `${theme}-` : '';
fs.mkdirSync(evidenceDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-sidechat-'));
const dataDir = path.join(tmp, 'data');
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'side-chat\n');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let providerTurns = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    providerTurns += 1;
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
    res.write(chunk({ role: 'assistant', content: '侧边对话已接通。' }));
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
}, 120_000);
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
  await send('Runtime.enable');
  await sleep(1500);

  const prepared = await evaluate(`(async () => {
    try {
      await window.jiushililu.saveProviderConfig({
        id: 'fake-openai', name: '本地', protocol: 'openai-compatible',
        baseUrl: 'http://127.0.0.1:${providerPort}', defaultModelId: 'fake-model',
      });
      await window.jiushililu.setProviderKey({ providerId: 'fake-openai', apiKey: 'sk-x' });
      // 侧边会话继承主会话的默认模型；不设默认模型时输入台会拦「未配置 Key」。
      await window.jiushililu.updateSettings({
        defaultProviderId: 'fake-openai',
        defaultModelId: 'fake-model',
        theme: ${JSON.stringify(theme)},
        locale: 'zh-CN',
        onboardingCompleted: true,
      });
      const session = await window.jiushililu.createSession({
        title: '侧边页签验收', workspaceRoot: ${JSON.stringify(workspace)}, permissionMode: 'ask',
      });
      return { ok: true, sessionId: session.id };
    } catch (e) {
      return { ok: false, message: e?.message };
    }
  })()`);
  check('准备供应商与会话', prepared?.ok === true, JSON.stringify(prepared).slice(0, 120));

  // 刷新让 providers 列表带上 hasApiKey（设置写入后界面不会自动重取）。
  await send('Page.reload', { ignoreCache: true });
  await sleep(3500);
  const provState = await evaluate(`(async () => {
    const list = await window.jiushililu.listProviderConfigs();
    return list.map((p) => ({ id: p.id, hasApiKey: p.hasApiKey }));
  })()`);
  check('供应商已带 Key', Array.isArray(provState) && provState.some((p) => p.id === 'fake-openai' && p.hasApiKey), JSON.stringify(provState));
  const entry = await centerOf('button, [role="button"], a, div', '^侧边页签验收$');
  if (entry) await clickAt(entry.x, entry.y);
  await sleep(1500);
  check('进入会话', entry !== null);

  // 确认输入台模型已就绪（模型按钮不应再显示「未配置 Key」）。
  const modelReady = await evaluate(`(() => {
    const body = document.body.innerText;
    return { notConfigured: body.includes('未配置 Key'), hasModel: body.includes('fake-model') };
  })()`);
  check('输入台模型已就绪', modelReady?.notConfigured === false, JSON.stringify(modelReady));

  // 侧边对话入口已统一进右侧工作台空态菜单：先开工作台，再从「从这里开始」选择。
  const workbenchButton = await centerOf('button[aria-label="打开工作台"]');
  check('会话头部提供工作台入口', workbenchButton !== null);
  if (workbenchButton) await clickAt(workbenchButton.x, workbenchButton.y);
  await sleep(900);
  for (let i = 0; i < 80; i += 1) {
    if (await evaluate(`Boolean(document.querySelector('section[aria-label="右侧工作台"]'))`)) break;
    await sleep(100);
  }
  let sideStarter = await centerOf('section[aria-label="右侧工作台"] button', '^侧边对话');
  if (!sideStarter) {
    const addTab = await centerOf('section[aria-label="右侧工作台"] button[aria-label="新建工作台页签"]');
    if (addTab) await clickAt(addTab.x, addTab.y);
    await sleep(600);
    sideStarter = await centerOf('section[aria-label="右侧工作台"] button', '^侧边对话');
  }
  check('工作台空态提供侧边对话入口', sideStarter !== null);
  if (sideStarter) await clickAt(sideStarter.x, sideStarter.y);
  await sleep(2500);

  const state = await evaluate(`(() => {
    const tabs = [...document.querySelectorAll('[role="tab"], button')]
      .map((n) => (n.textContent || '').trim())
      .filter((t) => t.length > 0 && t.length < 20);
    const dialog = document.querySelector('[role="dialog"][aria-modal="true"]');
    const region = document.querySelector('[role="region"][aria-label="侧边对话"]');
    return {
      hasSideChatTab: tabs.includes('侧边对话'),
      hasFloatingDialog: !!dialog,
      hasEmbeddedRegion: !!region,
      bodyHasTitle: document.body.innerText.includes('侧边对话'),
    };
  })()`);
  check('工作台出现「侧边对话」页签', state?.hasSideChatTab === true, JSON.stringify(state).slice(0, 160));
  check('不再是浮层对话框', state?.hasFloatingDialog === false);
  await shot('01-side-chat-tab.png');

  // 在侧边面板里发第一条消息；支线会话在首条消息时建立。
  const sideComposer = await evaluate(`(() => {
    const side = document.querySelector('[role="region"][aria-label="侧边对话"]');
    if (!side) return null;
    const box = side.querySelector('[data-placeholder] [contenteditable="true"]') || side.querySelector('[contenteditable="true"]');
    if (!box) return null;
    const r = box.getBoundingClientRect();
    return { x: r.left + 40, y: r.top + 15 };
  })()`);
  check('侧边面板内有输入台', sideComposer !== null);

  // 诊断：侧边面板的模型按钮文案（应显示 fake-model，不应显示「未配置」）。
  const sideModel = await evaluate(`(() => {
    const side = document.querySelector('[role="region"][aria-label="侧边对话"]');
    if (!side) return null;
    return { text: (side.innerText || '').slice(0, 260) };
  })()`);
  console.log('[诊断] 侧边模型区：', JSON.stringify(sideModel).slice(0, 260));
  if (sideComposer) {
    await clickAt(sideComposer.x, sideComposer.y);
    await sleep(300);
    for (const ch of '你好侧边') {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      await sleep(25);
    }
    await sleep(300);
    // 点发送按钮（与用户实际操作一致；Enter 键位另有单测覆盖）。
    const sendBtn = await evaluate(`(() => {
      const side = document.querySelector('[role="region"][aria-label="侧边对话"]');
      const btn = side?.querySelector('[aria-label="发送消息"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (sendBtn) await clickAt(sendBtn.x, sendBtn.y);
    await sleep(2500);
  }
  const errText = await evaluate(`(() => {
    const side = document.querySelector('[role="region"][aria-label="侧边对话"]');
    return (side?.innerText ?? '').slice(0, 500);
  })()`);
  if (!(errText ?? '').includes('侧边对话已接通')) {
    console.log('[诊断] 侧边面板文本：', String(errText).replace(/s+/g, ' ').slice(0, 300));
  }
  const sideReplied = await evaluate(`(() => {
    const side = document.querySelector('[role="region"][aria-label="侧边对话"]');
    return { text: (side?.innerText ?? '').slice(0, 400), turns: ${providerTurns} };
  })()`);
  check(
    '侧边对话可独立收发',
    (sideReplied?.text ?? '').includes('侧边对话已接通'),
    (sideReplied?.text ?? '').replace(/\s+/g, ' ').slice(0, 120),
  );
  const sideSessions = await evaluate(`(async () => {
    const list = await window.jiushililu.listSessions(null);
    const main = list.find((s) => s.title === '侧边页签验收');
    if (!main) return { ok: false };
    const sides = await window.jiushililu.listSideSessions(main.id);
    return { ok: true, count: sides.length, title: sides[0]?.title ?? null };
  })()`);
  check('首条消息后侧边会话独立建立', sideSessions?.ok === true && (sideSessions?.count ?? 0) >= 1, JSON.stringify(sideSessions));
  await shot('02-side-chat-reply.png');

  clearTimeout(hardStop);
  fs.writeFileSync(
    path.join(evidenceDir, packet === 'ds-4' ? `${theme}-result.json` : 'result.json'),
    JSON.stringify({ packet, theme, results, providerTurns }, null, 2),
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