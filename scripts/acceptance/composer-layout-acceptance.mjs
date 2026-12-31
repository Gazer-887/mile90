// 真机验收：输入台布局归属（T-6 待办进胶囊 / T-8「+」菜单不截断 / T-9 模式菜单 / T-14 模式胶囊可退出）。
// 待办只能由模型的 todo_write 写入，所以这里用本地假 provider 触发一次 todo_write；
// 工作模式走真实点击路径（「+」菜单 → 计划）。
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
const port = Number(process.env.JSL_ACCEPTANCE_PORT ?? 9363);
const packet = process.env.JSL_ACCEPTANCE_PACKET ?? 'ds-2';
const theme = process.env.JSL_THEME ?? 'light';
const evidenceDir = path.join(rootDir, 'evidence', packet);
const evidencePrefix = packet === 'ds-3' || packet === 'ds-4' ? `${theme}-` : '';
fs.mkdirSync(evidenceDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-layout-'));
const dataDir = path.join(tmp, 'data');
const workspace = path.join(tmp, 'workspace');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
fs.mkdirSync(workspace, { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'composer-layout\n');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 假 provider：第一轮调 todo_write 写两条待办，第二轮给最终答复。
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
    const model = payload.model ?? 'fake-model';
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = (delta, finish) =>
      `data: ${JSON.stringify({
        id: 'chatcmpl-layout',
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta, finish_reason: finish ?? null }],
      })}\n\n`;
    if (!sawToolResult) {
      res.write(
        chunk({
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: 'call_todo_1',
              type: 'function',
              function: {
                name: 'todo_write',
                arguments: JSON.stringify({
                  todos: [
                    { id: 't1', content: '修问答卡片', status: 'completed' },
                    { id: 't2', content: '修消息操作条', status: 'in_progress' },
                  ],
                }),
              },
            },
          ],
        }),
      );
      res.write(chunk({}, 'tool_calls'));
    } else {
      res.write(chunk({ role: 'assistant', content: '待办已更新。' }));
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
  { cwd: rootDir, stdio: ['ignore', 'ignore', 'inherit'] },
);
let childStartError;
child.once('error', (error) => { childStartError = error; });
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
    if (childStartError) throw childStartError;
    if (child.exitCode !== null) throw new Error(`Electron 在 CDP 就绪前退出（${child.exitCode}）`);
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
let ws;
let id = 0;
const pending = new Map();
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
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
};
const centerOf = (selector, textPattern = null) =>
  evaluate(`(() => {
    const list = [...document.querySelectorAll(${JSON.stringify(selector)})];
    const el = ${textPattern ? `list.find((n) => new RegExp(${JSON.stringify(textPattern)}).test(n.textContent || ''))` : 'list[0]'};
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
const pressEscape = () =>
  send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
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
  const target = await getTarget();
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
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
      const session = await window.jiushililu.createSession({
        title: '布局验收',
        workspaceRoot: ${JSON.stringify(workspace)},
        permissionMode: 'ask',
      });
      return { ok: true, sessionId: session.id };
    } catch (e) {
      return { ok: false, message: e?.message };
    }
  })()`);
  check('准备供应商与会话', configured?.ok === true, JSON.stringify(configured).slice(0, 160));
  const sessionId = configured?.sessionId ?? '';
  if (packet === 'ds-3' || packet === 'ds-4') {
    const themed = await evaluate(`(async () => {
      try {
        await window.jiushililu.updateSettings({ theme: ${JSON.stringify(theme)}, locale: 'zh-CN', onboardingCompleted: true });
        return true;
      } catch (e) {
        return false;
      }
    })()`);
    check(`切换到${theme === 'dark' ? '深色' : '浅色'}验收主题`, themed === true);
  }

  await send('Page.reload', { ignoreCache: true });
  await sleep(3000);
  const entry = await centerOf('button, [role="button"], a, div', '^布局验收$');
  if (entry) await clickAt(entry.x, entry.y);
  await sleep(1500);
  check('从左侧栏进入会话', entry !== null);

  // 让模型写两条待办（真实 todo_write 工具链路）
  await evaluate(`(() => {
    window.jiushililu.send({
      sessionId: ${JSON.stringify(sessionId)},
      text: '写两条待办',
      providerId: 'fake-openai',
      modelId: 'fake-model',
    }).catch(() => undefined);
    return true;
  })()`);
  let todoShown = false;
  let todoLabel = '';
  for (let i = 0; i < 120; i += 1) {
    const state = await evaluate(`(() => {
      const item = document.querySelector('[data-twin-rail-item="todos"]');
      return { label: item ? item.getAttribute('aria-label') : '', body: document.body.innerText };
    })()`);
    todoLabel = state?.label ?? '';
    if (/待办\s*1\/2/.test(todoLabel)) {
      todoShown = true;
      break;
    }
    await sleep(150);
  }
  check('待办进入输入台上轨', todoShown, todoLabel);
  const composerHasTodo = await evaluate(`(() => {
    const el = document.querySelector('[aria-label="消息输入框"]');
    if (!el) return false;
    const surface = el.closest('div[class*="composer"]') || el.parentElement?.parentElement;
    return /待办\\s*\\d+\\/\\d+/.test(surface ? surface.innerText : '');
  })()`);
  check('输入区不再显示待办条', composerHasTodo === false);
  await shot('01-capsule-with-todos.png');

  // DS-2：消息正文保持可选，输入框保持文本选择，页面 chrome 默认禁选。
  const selectionStyles = await evaluate(`(() => {
    const message = document.querySelector('[data-message-selectable="true"]');
    const input = document.querySelector('[aria-label="消息输入框"]');
    return {
      body: getComputedStyle(document.body).userSelect,
      message: message ? getComputedStyle(message).userSelect : null,
      input: input ? getComputedStyle(input).userSelect : null,
    };
  })()`);
  check('全局禁选且消息/输入白名单生效', selectionStyles?.body === 'none' && selectionStyles?.message === 'text' && selectionStyles?.input === 'text', JSON.stringify(selectionStyles));

  // DS-2：拖拽类控件越过阈值才锁选区，pointerup 后必解除。
  const dragLock = await evaluate(`(() => {
    const splitter = document.querySelector('.shell-pane-splitter');
    if (!splitter) return { found: false };
    const down = new PointerEvent('pointerdown', { bubbles: true, isPrimary: true, button: 0, pointerId: 7, clientX: 100, clientY: 100 });
    splitter.dispatchEvent(down);
    window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 7, clientX: 120, clientY: 100 }));
    const locked = document.documentElement.dataset.dragging === 'true';
    window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7 }));
    return { found: true, locked, unlocked: document.documentElement.dataset.dragging !== 'true' };
  })()`);
  check('拖拽阈值锁与 pointerup 收口', dragLock?.found === true && dragLock?.locked === true && dragLock?.unlocked === true, JSON.stringify(dragLock));

  // Range 只用于定位字形，实际选区由 Chromium 的鼠标拖选产生。
  const annotationPoints = await evaluate(`(() => {
    const root = [...document.querySelectorAll('[data-message-selectable="true"]')].find((el) => (el.textContent || '').includes('待办已更新'));
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node && !(node.textContent || '').includes('待办已更新')) node = walker.nextNode();
    if (!node) return null;
    root.scrollIntoView({ block: 'center' });
    const start = node.textContent.indexOf('待办已更新');
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + 5);
    const rect = range.getBoundingClientRect();
    return rect.width ? { start: rect.left + 1, end: rect.right - 1, y: rect.top + rect.height / 2 } : null;
  })()`);
  if (annotationPoints) {
    const { start, end, y } = annotationPoints;
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: start, y, button: 'left', buttons: 1, clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: end, y, button: 'left', buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: end, y, button: 'left', clickCount: 1 });
  }
  await sleep(300);
  const excerpt = await evaluate('window.getSelection()?.toString()');
  const annotate = await centerOf('[data-testid="message-selection-popover"] button', '^批注$');
  if (annotate) await clickAt(annotate.x, annotate.y);
  await sleep(250);
  const editor = await centerOf('input[aria-label="批注内容"]');
  if (editor) {
    await clickAt(editor.x, editor.y);
    await send('Input.insertText', { text: '编号批注验收' });
    const save = await centerOf('button', '^保存批注$');
    if (save) await clickAt(save.x, save.y);
  }
  await sleep(300);
  const badge = await centerOf('[data-message-selectable="true"] [data-annotation-badge="1"]');
  if (badge) await clickAt(badge.x, badge.y);
  await sleep(250);
  const reopened = await evaluate(`document.querySelector('input[aria-label="批注内容"]')?.value`);
  check('消息划词后保存并从编号重开原批注', excerpt === '待办已更新' && reopened === '编号批注验收', JSON.stringify({ excerpt, reopened }));
  await shot('01b-selection-annotation.png');
  await pressEscape();
  await sleep(300);

  const todoBox = await centerOf('[data-twin-rail-item="todos"]');
  if (todoBox) await clickAt(todoBox.x, todoBox.y);
  await sleep(600);
  const popoverText = await evaluate(`(() => {
    const el = document.querySelector('[data-testid="twin-rail-popover-todos"]') || document.body;
    return el.innerText.slice(0, 700);
  })()`);
  check(
    '上轨待办浮层显示全量',
    /修问答卡片/.test(popoverText) && /修消息操作条/.test(popoverText),
    popoverText.replace(/\s+/g, ' ').slice(0, 140),
  );
  await shot('02-todos-popover.png');
  await pressEscape();
  await sleep(400);

  const plusBox = await centerOf('[aria-label="添加内容或切换能力"]');
  if (plusBox) await clickAt(plusBox.x, plusBox.y);
  await sleep(600);
  const menuState = await evaluate(`(() => {
    const menu = document.querySelector('[role="menu"]');
    if (!menu) return null;
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    return {
      itemCount: items.length,
      scrollable: menu.scrollHeight > menu.clientHeight + 2,
      menuHeight: Math.round(menu.getBoundingClientRect().height),
      texts: items.map((i) => (i.innerText || '').split('\\n')[0]).filter(Boolean),
    };
  })()`);
  check('「+」菜单条目齐全', (menuState?.itemCount ?? 0) >= 6, JSON.stringify(menuState?.texts));
  check('「+」菜单不滚动截断', menuState?.scrollable === false, `height=${menuState?.menuHeight}`);
  await shot('03-plus-menu.png');

  // 当前工作模式从输入台斜杠命令进入；不再寻找退休胶囊。
  await pressEscape();
  await sleep(300);
  const inputBox = await centerOf('[aria-label="消息输入框"]');
  if (inputBox) await clickAt(inputBox.x, inputBox.y);
  await send('Input.insertText', { text: '/' });
  await sleep(500);
  const slashState = await evaluate(`(() => {
    const options = [...document.querySelectorAll('[role="option"]')];
    return { count: options.length, texts: options.map((item) => (item.textContent || '').trim()) };
  })()`);
  check('斜杠菜单提供计划与目标入口', slashState?.count >= 2 && slashState?.texts.some((text) => text.includes('/plan')) && slashState?.texts.some((text) => text.includes('/goal')), JSON.stringify(slashState?.texts.slice(0, 12)));
  await shot('04-slash-plan-goal.png');
  await pressEscape();
  await sleep(300);

  // DS-2：设置、定时任务、插件市场三个全宽舞台对称居中。
  const openStage = async (label, selector) => {
    const opened = await evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || b.textContent || '').trim() === ${JSON.stringify(label)});
      if (!button) return false;
      button.click();
      return true;
    })()`);
    if (!opened) return { opened: false };
    for (let i = 0; i < 100; i += 1) {
      const state = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        const parent = el.parentElement;
        const parentLeft = parent.getBoundingClientRect().left + parent.clientLeft;
        const style = getComputedStyle(el);
        const parentStyle = getComputedStyle(parent);
        return {
          centerDelta: Math.abs((r.left + r.width / 2) - (parentLeft + parent.clientWidth / 2)),
          paddingDelta: Math.abs(parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)),
          parentPaddingDelta: Math.abs(parseFloat(parentStyle.paddingLeft) - parseFloat(parentStyle.paddingRight)),
        };
      })()`);
      if (state) {
        await sleep(400);
        await evaluate('document.activeElement?.blur()');
        return { opened: true, ...state };
      }
      await sleep(100);
    }
    return { opened: true, missing: true };
  };
  const isCentered = (stage) => stage?.opened === true && stage.centerDelta <= 2 && stage.paddingDelta === 0 && stage.parentPaddingDelta === 0;
  const settingsStage = await openStage('设置', '[aria-label="设置"][role="dialog"] > main > div');
  check('设置页内容对称居中', isCentered(settingsStage), JSON.stringify(settingsStage));
  await shot('05-settings-centered.png');
  await pressEscape();
  await sleep(500);
  const scheduleStage = await openStage('定时任务', '[data-scheduled-tasks-pane]');
  check('定时任务主舞台居中', isCentered(scheduleStage), JSON.stringify(scheduleStage));
  await shot('06-schedules-centered.png');
  const pluginStage = await openStage('插件市场', '[data-plugins-pane="stage"] > section');
  check('插件市场主舞台居中', isCentered(pluginStage), JSON.stringify(pluginStage));
  await shot('07-plugins-centered.png');

  if (packet === 'ds-3' || packet === 'ds-4') {
    const settingsOpened = await openStage('设置', '[aria-label="设置"][role="dialog"] > main > div');
    check('DS-3 设置覆盖层可打开', settingsOpened?.opened === true, JSON.stringify(settingsOpened));

    const openSection = async (label) => {
      const clicked = await evaluate(`(() => {
        const root = document.querySelector('[aria-label="设置"][role="dialog"]');
        const button = root ? [...root.querySelectorAll('nav button')].find((item) => (item.textContent || '').trim() === ${JSON.stringify(label)}) : null;
        if (!button) return false;
        button.click();
        return true;
      })()`);
      await sleep(700);
      return clicked;
    };
    const buttonState = (label) => evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((item) =>
        item.getClientRects().length > 0 && (item.textContent || '').trim() === ${JSON.stringify(label)});
      return button ? { className: button.className, disabled: button.disabled } : null;
    })()`);
    const hasClass = (state, token) => Boolean(state?.className?.includes(token));

    check('进入通用设置', await openSection('通用'));
    const language = await evaluate(`(() => {
      const trigger = document.querySelector('[aria-label="语言"]');
      return trigger ? { className: trigger.className, tagName: trigger.tagName } : null;
    })()`);
    check('通用语言使用共享下拉', language?.tagName === 'BUTTON' && hasClass(language, 'select-menu-trigger'), JSON.stringify(language));
    await shot('08-general-select.png');

    check('进入模型与供应商', await openSection('模型与供应商'));
    await sleep(900);
    const providerActions = await evaluate(`(() => {
      const main = document.querySelector('[aria-label="设置"][role="dialog"] > main');
      const edit = main ? [...main.querySelectorAll('button')].find((item) => (item.textContent || '').trim() === '编辑') : null;
      const bar = edit?.parentElement;
      const modelRow = main?.querySelector('[data-model-list="members"] [data-member="true"]');
      return {
        actions: bar ? [...bar.querySelectorAll('button')].map((item) => ({ text: (item.textContent || '').trim(), className: item.className })) : [],
        modelRowClass: modelRow?.className ?? '',
      };
    })()`);
    const actionByText = (text) => providerActions?.actions?.find((item) => item.text === text);
    check('供应商操作栏只有编辑一枚钢印', providerActions?.actions?.filter((item) => item.className.includes('control-stamp')).length === 1
      && actionByText('编辑')?.className.includes('control-stamp')
      && !actionByText('测试连接')?.className.includes('control-stamp')
      && actionByText('删除')?.className.includes('text-[var(--status-danger)]'), JSON.stringify(providerActions?.actions));
    check('模型行使用容器六列轨', providerActions?.modelRowClass?.includes('@min-[36rem]/provider-models:grid-cols-') === true, providerActions?.modelRowClass);
    await shot('09-provider-actions.png');

    check('进入行为与工具', await openSection('行为与工具'));
    const allowed = await buttonState('添加目录');
    const sensitive = await buttonState('添加高敏目录');
    const denied = await buttonState('添加禁用目录');
    check('目录权限按放行/高敏/禁用分色', hasClass(allowed, 'control-success') && hasClass(sensitive, 'control-warning') && hasClass(denied, 'control-danger'), JSON.stringify({ allowed, sensitive, denied }));
    await shot('10-behavior-permissions.png');

    check('进入内置浏览器', await openSection('内置浏览器'));
    const clearCache = await buttonState('清除缓存');
    const clearHistory = await buttonState('清除浏览记录');
    const clearAll = await buttonState('清除全部浏览器数据');
    check('浏览器清理按缓存/历史/全部分色', hasClass(clearCache, 'control-warning') && hasClass(clearHistory, 'control-warning') && hasClass(clearAll, 'control-danger'), JSON.stringify({ clearCache, clearHistory, clearAll }));
    await shot('11-browser-clear.png');

    check('进入团队', await openSection('团队'));
    const presetsOpened = await evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find((item) => (item.textContent || '').includes('内置预设'));
      if (!button) return false;
      button.click();
      return true;
    })()`);
    await sleep(700);
    const templateActions = await evaluate(`(() => [...document.querySelectorAll('[data-template-actions]')].map((item) => item.className))()`);
    check('团队模板卡共享固定操作列轨', presetsOpened === true && templateActions.length > 0 && templateActions.every((className) => className.includes('@min-[44rem]/team-template:grid-cols-[6rem_8.5rem_6rem_5rem]')), JSON.stringify(templateActions));
    await shot('12-team-template-grid.png');

    for (const [label, createLabel, shotName] of [
      ['命令', '新建命令', '13-commands.png'],
      ['技能', '新建技能', '14-skills.png'],
      ['钩子', '新建钩子', '15-hooks.png'],
      ['MCP 服务器', '添加服务器', '16-mcp.png'],
      ['子智能体', '新建子智能体', '17-subagents.png'],
    ]) {
      check(`进入${label}`, await openSection(label));
      const create = await buttonState(createLabel);
      const listState = await evaluate(`(() => {
        const list = document.querySelector('[aria-label="设置"][role="dialog"] [data-master-list]');
        return list ? { className: list.className } : null;
      })()`);
      check(`${label}新建入口为主色且列表底部留白`, hasClass(create, 'control-primary') && hasClass(listState, 'pb-2'), JSON.stringify({ create, listState }));
      await shot(shotName);
    }

    check('进入数据与目录', await openSection('数据与目录'));
    const retention = await evaluate(`(() => {
      const trigger = document.querySelector('[aria-label="用量留痕周期"]');
      return trigger ? { className: trigger.className, tagName: trigger.tagName } : null;
    })()`);
    check('用量留痕周期使用共享下拉', retention?.tagName === 'BUTTON' && hasClass(retention, 'select-menu-trigger'), JSON.stringify(retention));
    await shot('18-data-retention.png');
  }

  if (packet === 'ds-4') {
    await pressEscape();
    await sleep(500);
    const sessionRow = await centerOf('[data-session-row-id]', '布局验收');
    check('从插件市场返回布局验收会话', sessionRow !== null);
    if (sessionRow) await clickAt(sessionRow.x, sessionRow.y);
    await sleep(1000);

    const bulkToggle = await centerOf('[data-testid="sidebar-bulk-select-toggle"]');
    check('左栏多选入口可见', bulkToggle !== null);
    if (bulkToggle) await clickAt(bulkToggle.x, bulkToggle.y);
    await sleep(600);
    const bulkState = await evaluate(`(() => {
      const bar = document.querySelector('[data-testid="sidebar-bulk-action-bar"]');
      const control = bar?.querySelector('[data-testid="sidebar-bulk-control-layer"]');
      const action = bar?.querySelector('[data-testid="sidebar-bulk-action-layer"]');
      const confirm = bar?.querySelector('[data-testid="sidebar-bulk-confirm"]');
      const remove = bar?.querySelector('[data-testid="sidebar-bulk-delete"]');
      return {
        opened: Boolean(bar),
        control: Boolean(control),
        actionDisplay: action ? getComputedStyle(action).display : null,
        actionColumns: action ? getComputedStyle(action).gridTemplateColumns : null,
        confirmClass: confirm?.className ?? '',
        removeClass: remove?.className ?? '',
        selectAll: Boolean(bar?.querySelector('[data-testid="sidebar-bulk-select-all"]')),
        selectShort: Boolean(bar?.querySelector('[data-testid="sidebar-bulk-select-short"]')),
      };
    })()`);
    check('左栏多选分为控制层与齐平执行层', bulkState?.opened === true && bulkState?.control === true
      && bulkState?.actionDisplay === 'grid' && bulkState?.selectAll === true && bulkState?.selectShort === true, JSON.stringify(bulkState));
    check('归档与删除使用靛蓝/朱砂钢印', bulkState?.confirmClass?.includes('control-info') && bulkState?.removeClass?.includes('control-danger'), JSON.stringify({ confirm: bulkState?.confirmClass, remove: bulkState?.removeClass }));
    await shot('19-sidebar-bulk.png');
    const bulkCancel = await centerOf('[data-testid="sidebar-bulk-cancel"]');
    if (bulkCancel) await clickAt(bulkCancel.x, bulkCancel.y);
    await sleep(400);

    const workbenchOpened = await evaluate(`(() => {
      if (document.querySelector('section[aria-label="右侧工作台"]')) return true;
      const button = document.querySelector('button[aria-label="打开工作台"]')
        || [...document.querySelectorAll('button[aria-label*="工作台"]')].find((item) => item.getClientRects().length > 0);
      if (!button) return false;
      button.click();
      return true;
    })()`);
    check('从会话头部打开工作台', workbenchOpened === true);
    for (let i = 0; i < 80; i += 1) {
      if (await evaluate(`Boolean(document.querySelector('section[aria-label="右侧工作台"]'))`)) break;
      await sleep(100);
    }

    const openExternal = async () => evaluate(`(() => {
      const scoped = document.querySelector('section[aria-label="右侧工作台"]');
      if (!scoped) return false;
      const starter = [...scoped.querySelectorAll('button')].find((item) => (item.textContent || '').trim().startsWith('外援'));
      if (starter) {
        starter.click();
        return true;
      }
      const add = scoped.querySelector('button[aria-label="新建工作台页签"]');
      if (!add) return false;
      add.click();
      return false;
    })()`);
    let externalOpened = await openExternal();
    if (!externalOpened) {
      await sleep(500);
      externalOpened = await openExternal();
    }
    for (let i = 0; i < 80; i += 1) {
      if (await evaluate(`Boolean(document.querySelector('[data-testid="external-cli-pane"]'))`)) break;
      await sleep(100);
    }
    const externalState = await evaluate(`(() => {
      const pane = document.querySelector('[data-testid="external-cli-pane"]');
      const tab = [...document.querySelectorAll('[data-workbench-tab-id]')].find((item) => (item.textContent || '').includes('外援'));
      const header = pane?.querySelector('header');
      const hint = header?.querySelector('p');
      const composer = pane?.querySelector('[data-external-cli-composer]');
      const mode = pane?.querySelector('[role="radiogroup"][aria-label="运行方式"]');
      return {
        opened: Boolean(pane),
        rootClass: pane?.className ?? '',
        hintClass: hint?.className ?? '',
        stats: header ? [...header.querySelectorAll('.tabular-nums')].length : 0,
        composerClass: composer?.className ?? '',
        mode: Boolean(mode),
        cards: pane ? [...pane.querySelectorAll('[data-external-cli-profile]')].length : 0,
        noProfile: pane?.textContent?.includes('还没有可用的外援 CLI') ?? false,
        tabTitle: tab?.getAttribute('title') ?? '',
        detachIcon: Boolean(tab?.querySelector('button[aria-label="拖出为独立窗口"]')),
      };
    })()`);
    check('外援侧边页可从工作台真实入口打开', externalState?.opened === true, JSON.stringify(externalState));
    check('外援顶部双层信息条不截断', externalState?.hintClass?.includes('truncate') === false && (externalState?.stats ?? 0) >= 3, JSON.stringify({ hint: externalState?.hintClass, stats: externalState?.stats }));
    check('外援底部使用一体化输入台与共享分段器', externalState?.composerClass?.includes('composer-surface') && externalState?.mode === true, JSON.stringify({ composer: externalState?.composerClass, mode: externalState?.mode }));
    check('外援页签只提示排序且不显示脱离图标', externalState?.detachIcon === false && externalState?.tabTitle?.includes('拖动可排序') === true, JSON.stringify({ title: externalState?.tabTitle, detachIcon: externalState?.detachIcon }));
    check('外援空态如实展示已检测 CLI 或无 CLI', (externalState?.cards ?? 0) > 0 || externalState?.noProfile === true, JSON.stringify({ cards: externalState?.cards, noProfile: externalState?.noProfile }));
    await shot('20-external-cli.png');

    const scratchpadEntry = await centerOf('button', '^便签$');
    check('左栏便签入口可见', scratchpadEntry !== null);
    if (scratchpadEntry) await clickAt(scratchpadEntry.x, scratchpadEntry.y);
    await sleep(900);
    const scratchpadState = await evaluate(`(() => {
      const group = [...document.querySelectorAll('[role="radiogroup"]')].find((item) =>
        [...item.querySelectorAll('[role="radio"]')].some((radio) => (radio.textContent || '').trim().startsWith('桌面')));
      return {
        opened: Boolean(group),
        radios: group ? [...group.querySelectorAll('[role="radio"]')].map((item) => (item.textContent || '').trim()) : [],
        stampedRadios: group ? [...group.querySelectorAll('[role="radio"]')].filter((item) => item.className.includes('control-stamp')).length : -1,
        newNote: [...document.querySelectorAll('button')].some((item) => (item.textContent || '').includes('新建便签')),
      };
    })()`);
    check('便签墙视图使用共享分段器', scratchpadState?.opened === true && scratchpadState?.stampedRadios === 0 && scratchpadState?.newNote === true, JSON.stringify(scratchpadState));
    await shot('21-scratchpad.png');
  }

  fs.writeFileSync(
    path.join(evidenceDir, packet === 'ds-3' || packet === 'ds-4' ? `${theme}-result.json` : 'result.json'),
    JSON.stringify({ packet, theme, results, providerTurns }, null, 2),
  );
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${failed === 0 ? '全部通过' : `${failed} 项失败`}（provider 调用 ${providerTurns} 次）`);
  process.exitCode = failed === 0 ? 0 : 1;
} finally {
  clearTimeout(hardStop);
  ws?.close();
  child.kill();
  server.close();
  await sleep(900);
  fs.rmSync(tmp, { recursive: true, force: true });
  setTimeout(() => process.exit(process.exitCode ?? 0), 100);
}
