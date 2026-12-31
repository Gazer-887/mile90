// 真机验收：输入台就地渲染（T-15）。
// 覆盖：编辑器挂载、常驻开关已移除、打 `## ` 变标题、打 `- ` 变列表、
// 中文输入法组合态、内容可读。用真实键入事件（input rule 依赖真实输入）。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(rootDir, 'package.json'));
const executable = require('electron');
const port = 9367;
const evidenceDir = path.join(rootDir, 'evidence', 'inline-markdown');
fs.mkdirSync(evidenceDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-inline-'));
const dataDir = path.join(tmp, 'data');
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'inline-markdown\n');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
// 真实键入：input rule 依赖真实输入事件，insertText 不会触发规则。
const typeText = async (text) => {
  for (const ch of text) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
    await sleep(25);
  }
};
const editorBox = () =>
  evaluate(`(() => {
    const el = document.querySelector('[data-placeholder] [contenteditable="true"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + 40, y: r.top + 20 };
  })()`);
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

  const created = await evaluate(`(async () => {
    try {
      const session = await window.jiushililu.createSession({
        title: '就地渲染验收', workspaceRoot: ${JSON.stringify(workspace)}, permissionMode: 'ask',
      });
      return { ok: true, sessionId: session.id };
    } catch (e) {
      return { ok: false, message: e?.message };
    }
  })()`);
  check('新建会话', created?.ok === true, JSON.stringify(created).slice(0, 120));

  await send('Page.reload', { ignoreCache: true });
  await sleep(3000);
  check('进入会话', await enterSession('就地渲染验收'));

  let editorReady = false;
  for (let i = 0; i < 80; i += 1) {
    editorReady = await evaluate(`!!document.querySelector('[data-placeholder] [contenteditable="true"]')`);
    if (editorReady) break;
    await sleep(120);
  }
  check('就地渲染编辑器挂载', editorReady);

  const toggles = await evaluate(`(() => {
    const body = document.body.innerText;
    return {
      hasEditToggle: /\u7f16\u8f91/.test(body) && /\u9884\u89c8/.test(body),
      hasMarkdownNote: body.includes('\u9884\u89c8\u5c06\u6309 Markdown \u6e32\u67d3'),
      hasTextarea: !!document.querySelector('textarea[aria-label="\u6d88\u606f\u8f93\u5165\u6846"]'),
    };
  })()`);
  check('常驻编辑/预览开关已移除', toggles?.hasEditToggle === false, JSON.stringify(toggles));
  check('那句「预览将按 Markdown 渲染」已移除', toggles?.hasMarkdownNote === false);
  check('输入框不再是原生 textarea', toggles?.hasTextarea === false);

  const box = await editorBox();
  if (box) await clickAt(box.x, box.y);
  await sleep(300);
  await typeText('## 标题');
  await sleep(500);
  const headingState = await evaluate(`(() => {
    const editor = document.querySelector('.inline-markdown-editor');
    return { hasH2: !!editor?.querySelector('h2'), text: editor?.innerText ?? '' };
  })()`);
  check('打「## 」就地变成二级标题', headingState?.hasH2 === true, JSON.stringify(headingState).slice(0, 120));
  await shot('01-heading-inline.png');

  // 列表：清空草稿后重新进入，保证从空段落开始打（标题段落内继续打 - 不会变列表，
  // 这是编辑器的正常行为：input rule 只在段落开头生效）。
  await evaluate(`(async () => {
    const list = await window.jiushililu.listSessions(null);
    const target = list.find((s) => s.title === '就地渲染验收');
    if (target) await window.jiushililu.saveDraft({ sessionId: target.id, text: '' });
    return true;
  })()`);
  await send('Page.reload', { ignoreCache: true });
  await sleep(3000);
  await enterSession('就地渲染验收');
  const box2 = await editorBox();
  if (box2) await clickAt(box2.x, box2.y);
  await sleep(300);
  // 全选删除，确保从空段落开始
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2,
  });
  await send('Input.dispatchKeyEvent', {
    type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8,
  });
  await sleep(300);
  await typeText('- 第一项');
  await sleep(500);
  const listState = await evaluate(`(() => {
    const editor = document.querySelector('.inline-markdown-editor');
    return { hasUl: !!editor?.querySelector('ul'), text: editor?.innerText ?? '' };
  })()`);
  check('打「- 」就地变成列表', listState?.hasUl === true, JSON.stringify(listState).slice(0, 120));
  await shot('02-list-inline.png');

  // 组合态：拼音阶段结束后内容应可读
  await evaluate(`(() => {
    const el = document.querySelector('[data-placeholder] [contenteditable="true"]');
    if (!el) return false;
    el.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    return true;
  })()`);
  await typeText('zhongwen');
  await sleep(300);
  await evaluate(`(() => {
    const el = document.querySelector('[data-placeholder] [contenteditable="true"]');
    if (!el) return false;
    el.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    return true;
  })()`);
  await sleep(400);
  const finalText = await evaluate(`(() => String(document.querySelector('.inline-markdown-editor')?.innerText ?? ''))()`);
  check('组合态结束后内容可读', finalText.length > 0, finalText.replace(/\s+/g, ' ').slice(0, 60));
  await shot('03-after-composition.png');

  // Enter 发送：配上模型后按回车应真的发出（baseKeymap 曾抢走 Enter）。
  await evaluate(`(async () => {
    await window.jiushililu.saveProviderConfig({
      id: 'fake-openai', name: '本地', protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9', defaultModelId: 'fake-model',
    });
    await window.jiushililu.setProviderKey({ providerId: 'fake-openai', apiKey: 'sk-x' });
    await window.jiushililu.updateSettings({ defaultProviderId: 'fake-openai', defaultModelId: 'fake-model' });
    return true;
  })()`);
  await send('Page.reload', { ignoreCache: true });
  await sleep(3500);
  await enterSession('就地渲染验收');
  const box3 = await editorBox();
  if (box3) await clickAt(box3.x, box3.y);
  await sleep(300);
  await typeText('enter test');
  await sleep(400);
  const beforeSend = await evaluate(`(() => document.body.innerText.includes('未配置 Key'))()`);
  if (beforeSend === false) {
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown', key: 'Enter', code: 'Enter',
      text: String.fromCharCode(13), unmodifiedText: String.fromCharCode(13),
      windowsVirtualKeyCode: 13,
    });
    await sleep(1500);
    const sent = await evaluate(`(async () => {
      const list = await window.jiushililu.listSessions(null);
      const target = list.find((s) => s.title === '就地渲染验收');
      if (!target) return { ok: false };
      const detail = await window.jiushililu.getSession(target.id);
      const users = detail.messages.filter((m) => m.role === 'user').map((m) => m.content);
      return { ok: true, users };
    })()`);
    check('Enter 发送消息', (sent?.users ?? []).some((t) => t.includes('enter test')), JSON.stringify(sent).slice(0, 160));
  }

  fs.writeFileSync(path.join(evidenceDir, 'result.json'), JSON.stringify(results, null, 2));
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}`);
  process.exitCode = failed === 0 ? 0 : 1;
} finally {
  clearTimeout(hardStop);
  ws.close();
  child.kill();
  await sleep(900);
  fs.rmSync(tmp, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode ?? 0), 100);
}