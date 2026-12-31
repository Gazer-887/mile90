// 多协议供应商界面真机验收：详情一行支持概况、模型生效协议徽章、表单检测候选区与高级折叠。
// 链路：CDP 驱动真实桌面渲染层 → 预加载桥 → IPC → 主进程。
// 覆盖：支持行/成员徽章写 modelProtocols 不丢面/检测候选区与加入/高级折叠默认收起与地址写库/窄窗 560×480/保存持久化。
// 说明：探测走真实探测链路，候选端点指向本脚本启动的本机回环 HTTP 服务（127.0.0.1:8123），
//      不访问任何第三方端点，也不产生外部计费请求；响应码确定，结果可复现。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..', '..');
const require = createRequire(import.meta.url);
const electronExe = require('electron');
const storageModuleUrl = pathToFileURL(path.join(rootDir, 'out', 'core', 'sqlite-storage.js')).href;
const TEST_MARKER = '.jiushililu-test-dir';
const CDP_PORT = Number(process.env.JSLL_CDP_PORT ?? 9337);
const EVIDENCE_DIR = path.join(rootDir, 'evidence', 'multi-protocol-ui');

const LOOPBACK = 'http://127.0.0.1:8123';
const LOOPBACK_ANTHROPIC = `${LOOPBACK}/anthropic`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(findValue, { timeoutMs = 20000, intervalMs = 250, label = '条件' }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await findValue();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await sleep(intervalMs);
  }
}

function killTree(pid) {
  if (!pid) return;
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
  } catch {
    // ignore
  }
}

async function connectCdp() {
  const target = await waitFor(
    async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
        const list = await res.json();
        return list.find((t) => t.type === 'page' && !String(t.url).startsWith('devtools://')) ?? null;
      } catch {
        return null;
      }
    },
    { timeoutMs: 40000, label: 'CDP 渲染页目标' },
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('CDP WebSocket 连接失败'));
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  };
  const send = (method, params) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression) => {
    const reply = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    const result = reply.result ?? {};
    if (result.exceptionDetails) {
      throw new Error(
        `渲染层求值异常：${JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails)}`,
      );
    }
    return result.result?.value;
  };
  const screenshot = async (name) => {
    const reply = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(EVIDENCE_DIR, `${name}.png`), Buffer.from(reply.result.data, 'base64'));
  };
  const setViewport = (width, height) =>
    send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  return { evaluate, screenshot, setViewport, close: () => ws.close() };
}

const DOM_HELPERS = `
window.__ui = {
  // Radix 菜单在 pointerdown 上开合，真实鼠标序列才点得动。
  press(el) {
    if (!el) return false;
    const opts = { bubbles: true, cancelable: true, button: 0, composed: true, detail: 1 };
    el.scrollIntoView({ block: 'nearest' });
    el.dispatchEvent(new PointerEvent('pointerdown', opts));
    el.dispatchEvent(new MouseEvent('mousedown', opts));
    el.dispatchEvent(new PointerEvent('pointerup', opts));
    el.dispatchEvent(new MouseEvent('mouseup', opts));
    el.click();
    return true;
  },
  byText(selector, text) {
    return [...document.querySelectorAll(selector)].find((e) =>
      (e.textContent || '').trim().includes(text),
    ) ?? null;
  },
  clickByText(selector, text) {
    const el = window.__ui.byText(selector, text);
    if (!el) return false;
    return window.__ui.press(el);
  },
  clickByLabel(label) {
    return window.__ui.press(document.querySelector('[aria-label="' + label + '"]'));
  },
  // 左导航项：按可见名精确命中，避免「模型」误点成「工具模型」。
  clickNavButton(text) {
    for (const aside of document.querySelectorAll('aside')) {
      const btn = [...aside.querySelectorAll('button')].find(
        (b) => (b.textContent || '').trim() === text,
      );
      if (btn) return window.__ui.press(btn);
    }
    return false;
  },
  labelStartsWith(prefix) {
    return document.querySelector('[aria-label^="' + prefix + '"]');
  },
  setInput(selector, value) {
    const el = document.querySelector(selector);
    if (!el) return false;
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  },
  text(selector) {
    const el = document.querySelector(selector);
    return el ? el.textContent.trim() : null;
  },
  factValue(label) {
    const dt = [...document.querySelectorAll('dt')].find((e) => e.textContent.trim() === label);
    return dt && dt.nextElementSibling ? dt.nextElementSibling.textContent.trim() : null;
  },
  detailsBySummary(text) {
    return [...document.querySelectorAll('details')].find(
      (d) => d.querySelector('summary')?.textContent.trim() === text,
    ) ?? null;
  },
  buttonIn(root, text) {
    if (!root) return null;
    return [...root.querySelectorAll('button')].find((b) => b.textContent.trim() === text) ?? null;
  },
  menuItem(text) {
    const menu = document.querySelector('[role="menu"]');
    if (!menu) return false;
    // 取命中文本的最深层元素，事件冒泡到菜单项本体。
    const all = [...menu.querySelectorAll('*')];
    const deepest = all.filter(
      (e) =>
        (e.textContent || '').trim().startsWith(text) &&
        ![...e.children].some((c) => (c.textContent || '').trim().startsWith(text)),
    );
    return window.__ui.press(deepest[0]);
  },
  menuItems() {
    const menu = document.querySelector('[role="menu"]');
    if (!menu) return null;
    const lines = (menu.innerText || '')
      .split('\\n')
      .map((line) => line.trim())
      .filter(Boolean);
    return lines.length > 0 ? lines : null;
  },
  probeArea() {
    return document.querySelector('section[aria-label="协议检测结果"]');
  },
  bodyHas(text) {
    return document.body.innerText.includes(text);
  },
  // 横向溢出检查：文档整体不出现横向滚动，且设置内容岛内的控件不越过容器右缘。
  // 导航条本身是横向滚动条（设计如此），按它的滚动容器判定，不算溢出。
  noHorizontalOverflow() {
    const doc = document.documentElement;
    if (doc.scrollWidth > window.innerWidth + 1) {
      return { ok: false, at: 'document', scrollWidth: doc.scrollWidth };
    }
    const main = document.querySelector('main');
    if (!main) return { ok: false, at: 'main-missing' };
    const box = main.getBoundingClientRect();
    const bad = [...main.querySelectorAll('input, button, select, section, li, details')].find((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      // 位于自身横向滚动容器里的元素由该容器负责滚动，不算页面溢出。
      let node = el.parentElement;
      while (node && node !== main) {
        const style = getComputedStyle(node);
        if (/(auto|scroll)/.test(style.overflowX) && node.scrollWidth > node.clientWidth) return false;
        node = node.parentElement;
      }
      return r.right > box.right + 1 || r.left < box.left - 1;
    });
    return bad ? { ok: false, at: bad.tagName + '.' + bad.className.slice(0, 40) } : { ok: true };
  },
  providerState(id) {
    return (async () => {
      const list = await window.jiushililu.listProviderConfigs();
      const p = list.find((x) => x.id === id) ?? null;
      if (!p) return null;
      return {
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        faces: (p.faces ?? []).map((f) => ({ protocol: f.protocol, baseUrl: f.baseUrl, authMode: f.authMode ?? null })),
        modelProtocols: p.modelProtocols ?? null,
        models: p.models ?? [],
        defaultModelId: p.defaultModelId,
      };
    })();
  },
};
true;
`;

async function main() {
  for (const entry of ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html']) {
    assert.ok(fs.existsSync(path.join(rootDir, entry)), `缺少产物：${entry}（先 npm run build）`);
  }
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-multi-protocol-ui-'));
  const dataDir = path.join(tmpRoot, 'data');
  const storageDir = path.join(dataDir, 'storage');
  fs.mkdirSync(storageDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_MARKER), 'multi-protocol-ui\n', 'utf8');
  fs.writeFileSync(path.join(storageDir, TEST_MARKER), 'multi-protocol-ui\n', 'utf8');

  // 本机回环桩服务：让检测结果确定且不触碰外网。
  //   /anthropic/messages      → 200（默认面可用）
  //   /v1/chat/completions     → 200（兼供面可用）
  //   /v1/responses            → 401（端点存在但鉴权失败 → 仍可加入）
  const stub = http.createServer((req, res) => {
    const url = req.url ?? '';
    res.setHeader('Content-Type', 'application/json');
    if (url.endsWith('/messages') || url.endsWith('/chat/completions')) {
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.endsWith('/responses')) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise((resolve, reject) => {
    stub.once('error', reject);
    stub.listen(8123, '127.0.0.1', resolve);
  });

  // 预置多协议供应商：本机回环地址（免 Key），默认面 A + 兼供面 O，第二个模型指定覆盖面。
  const { SqliteStorage } = await import(storageModuleUrl);
  const storage = new SqliteStorage({ dataDir: storageDir, requireTestMarker: true });
  storage.saveProviderConfig({
    id: 'multi-face',
    name: '多协议供应商',
    protocol: 'anthropic',
    baseUrl: LOOPBACK_ANTHROPIC,
    faces: [
      { protocol: 'anthropic', baseUrl: LOOPBACK_ANTHROPIC, authMode: 'x-api-key' },
      { protocol: 'openai-compatible', baseUrl: LOOPBACK, authMode: 'bearer' },
    ],
    defaultModelId: 'face-a',
    authMode: 'x-api-key',
    requestIdentity: 'default',
    models: ['face-a', 'face-b'],
    modelProtocols: { 'face-b': { defaultProtocol: 'openai-compatible' } },
  });
  storage.close();

  const cleanEnv = { ...process.env };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_PATH', 'DEEPSEEK_API_KEY', 'JIUSHILILU_TEST_ENV_CREDENTIAL']) {
    delete cleanEnv[k];
  }

  let child = null;
  let cdp = null;
  let childLog = '';
  try {
    child = spawn(
      electronExe,
      [rootDir, '--test-mode', '--data-dir', dataDir, `--remote-debugging-port=${CDP_PORT}`],
      {
        cwd: rootDir,
        env: { ...cleanEnv, JIUSHILILU_TEST_MODE: '1', JIUSHILILU_DATA_DIR: dataDir },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    child.stdout.on('data', (d) => { childLog += String(d); });
    child.stderr.on('data', (d) => { childLog += String(d); });

    cdp = await connectCdp();
    await waitFor(
      async () => cdp.evaluate('typeof window.jiushililu === "object" && !!window.jiushililu.getSettings'),
      { timeoutMs: 30000, label: '预加载桥' },
    );
    await cdp.evaluate(DOM_HELPERS);
    await cdp.setViewport(1280, 800);
    await sleep(500);

    // 1. 设置 → 模型 → 供应商详情
    assert.equal(await cdp.evaluate('window.__ui.clickByText("button", "设置")'), true, '未找到设置入口');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("返回工作区")'), { label: '设置覆盖层' });
    assert.equal(await cdp.evaluate('window.__ui.clickNavButton("供应商")'), true, '未找到供应商导航');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("多协议供应商")'), { label: '供应商详情' });
    await cdp.screenshot('01-detail-support-line');

    // 2. 详情只报可读协议胶囊与一行支持概况，不暴露每个协议面地址
    const detailProtocol = await cdp.evaluate('window.__ui.factValue("协议")');
    assert.ok(
      typeof detailProtocol === 'string' && detailProtocol.includes('支持 OpenAI / Anthropic'),
      `详情协议行不是可读协议名：${String(detailProtocol)}`,
    );
    const leaksBare = await cdp.evaluate(
      '(() => { const t = document.body.innerText; return (t.match(/http:\\/\\/127\\.0\\.0\\.1:8123(?![\\/\\w-])/g) || []).length; })()',
    );
    assert.equal(leaksBare, 0, '详情把兼供面地址铺开了');
    assert.equal(await cdp.evaluate('window.__ui.bodyHas("modelProtocols")'), false, '详情暴露了后端字段');
    assert.equal(await cdp.evaluate('window.__ui.bodyHas("兼供面")'), false, '详情暴露了兼供面字样');

    // 3. 成员行生效协议徽章
    const badgeA = await cdp.evaluate(
      'window.__ui.labelStartsWith("face-a 的生效协议")?.getAttribute("aria-label") ?? null',
    );
    const badgeB = await cdp.evaluate(
      'window.__ui.labelStartsWith("face-b 的生效协议")?.getAttribute("aria-label") ?? null',
    );
    assert.equal(badgeA, 'face-a 的生效协议：Anthropic（跟随默认面），点击更改');
    assert.equal(badgeB, 'face-b 的生效协议：OpenAI 兼容（模型级指定），点击更改');

    // 4. 徽章改协议：写 modelProtocols，且不丢协议面
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel(' + JSON.stringify(badgeA) + ')'), true, '徽章点不开');
    await waitFor(async () => cdp.evaluate('window.__ui.menuItems()'), { label: '协议菜单' });
    const items = await cdp.evaluate('window.__ui.menuItems()');
    assert.equal(items.includes('跟随默认'), true, '菜单缺少跟随默认');
    assert.equal(items.some((t) => t.startsWith('OpenAI 兼容')), true, '菜单缺少已声明兼供面');
    await cdp.screenshot('02-protocol-menu');
    assert.equal(await cdp.evaluate('window.__ui.menuItem("OpenAI 兼容")'), true, '未能选中兼供面');
    const assigned = await waitFor(
      async () => {
        const state = await cdp.evaluate('window.__ui.providerState("multi-face")');
        return state?.modelProtocols?.['face-a']?.defaultProtocol === 'openai-compatible' ? state : null;
      },
      { label: '模型协议落库' },
    );
    assert.equal(assigned.faces.length, 2, '写模型协议时丢掉了协议面');
    assert.equal(assigned.protocol, 'anthropic', '写模型协议改动了默认面');

    // 5. 选回「跟随默认」：覆盖被删除，协议面依旧完整
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel(' + JSON.stringify(badgeB) + ')'), true);
    await waitFor(async () => cdp.evaluate('window.__ui.menuItems()'), { label: '协议菜单二开' });
    assert.equal(await cdp.evaluate('window.__ui.menuItem("跟随默认")'), true, '未能选回跟随默认');
    const followed = await waitFor(
      async () => {
        const state = await cdp.evaluate('window.__ui.providerState("multi-face")');
        return state?.modelProtocols?.['face-b'] === undefined ? state : null;
      },
      { label: '跟随默认落库' },
    ).catch(async () => cdp.evaluate('window.__ui.providerState("multi-face")'));
    assert.equal(followed.modelProtocols['face-b'] ?? null, null, '跟随默认未删除覆盖');
    assert.equal(followed.faces.length, 2, '跟随默认写库丢了协议面');

    // 6. 编辑表单：检测入口、支持行、高级折叠默认收起
    assert.equal(await cdp.evaluate('window.__ui.clickByText("button", "编辑")'), true, '未找到编辑入口');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("检测协议")'), { label: '编辑表单' });
    await cdp.screenshot('03-form');
    assert.equal(
      await cdp.evaluate('window.__ui.bodyHas("检测会向候选端点各发一次最小请求，可能产生极少计费")'),
      true,
      '缺少计费提示',
    );
    assert.equal(
      await cdp.evaluate('window.__ui.byText("p", "支持 OpenAI / Anthropic") !== null'),
      true,
      '表单没有一行支持概况',
    );
    const foldClosed = await cdp.evaluate(
      'window.__ui.detailsBySummary("高级：协议面地址")?.open === false',
    );
    assert.equal(foldClosed, true, '高级折叠不是默认收起');

    // 7. 展开高级折叠：默认面只读陈述，兼供面地址可改
    assert.equal(
      await cdp.evaluate('window.__ui.press(window.__ui.detailsBySummary("高级：协议面地址")?.querySelector("summary"))'),
      true,
    );
    await sleep(200);
    const fold = await cdp.evaluate(`(() => {
      const d = window.__ui.detailsBySummary('高级：协议面地址');
      if (!d) return null;
      const input = d.querySelector('#provider-face-openai-compatible');
      return {
        open: d.open,
        hasDefaultMark: d.textContent.includes('默认面'),
        defaultRowAddress: d.querySelector('div')?.textContent.includes('${LOOPBACK_ANTHROPIC}') ?? false,
        inputValue: input ? input.value : null,
        removeCount: [...d.querySelectorAll('button')].filter((b) => b.textContent.trim() === '移除').length,
      };
    })()`);
    assert.equal(fold.open, true, '高级折叠没展开');
    assert.equal(fold.hasDefaultMark, true, '默认面缺少归属标注');
    assert.equal(fold.defaultRowAddress, true, '默认面未陈述自己的地址');
    assert.equal(fold.inputValue, LOOPBACK, '兼供面地址未带出');
    assert.equal(fold.removeCount, 1, '兼供面移除入口数量不对');
    await cdp.screenshot('04-advanced-fold');

    // 8. 检测协议：真实探测链路，候选端点指向本机桩服务（不访问外网）
    assert.equal(await cdp.evaluate('window.__ui.clickByText("button", "检测协议")'), true, '未找到检测协议按钮');
    await waitFor(async () => cdp.evaluate('window.__ui.probeArea() !== null'), { label: '检测结果区', timeoutMs: 40000 });
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("检测完成")'), { label: '检测完成', timeoutMs: 40000 });
    await cdp.screenshot('05-probe-candidates');
    const probeRows = await cdp.evaluate(`(() => {
      const area = window.__ui.probeArea();
      if (!area) return null;
      return {
        addButtons: [...area.querySelectorAll('button')].filter((b) => b.textContent.trim() === '加入').length,
        declaredMarks: (area.textContent.match(/已声明/g) || []).length,
        hasResponsesRow: area.textContent.includes('OpenAI Responses'),
        hasStatusText: /可用|鉴权失败|不存在|检测失败/.test(area.textContent),
        summary: area.textContent.replace(/\\s+/g, ' ').slice(0, 200),
      };
    })()`);
    assert.equal(probeRows.declaredMarks, 2, '已声明协议面应标注为已声明且不给加入');
    // 桩服务对 /v1/responses 回 401：端点存在但鉴权失败，仍可加入（补好 Key 就能用）。
    assert.equal(probeRows.addButtons, 1, '未声明的可加入协议面应只有一个加入入口');
    assert.equal(probeRows.hasResponsesRow, true, '候选区缺少未声明协议面');
    assert.equal(probeRows.hasStatusText, true, '候选行缺少状态文字');

    // 9. 加入候选面：支持行随之更新，候选不再可加入
    const addPressed = await cdp.evaluate(
      'window.__ui.press(window.__ui.buttonIn(window.__ui.probeArea(), "加入"))',
    );
    assert.equal(addPressed, true, '加入按钮点不动');
    await waitFor(
      async () => cdp.evaluate('window.__ui.byText("p", "支持 OpenAI / Responses / Anthropic") !== null'),
      { label: '支持行更新' },
    );
    const afterAdd = await cdp.evaluate(`(() => {
      const area = window.__ui.probeArea();
      return {
        addButtons: [...area.querySelectorAll('button')].filter((b) => b.textContent.trim() === '加入').length,
        declaredMarks: (area.textContent.match(/已声明/g) || []).length,
      };
    })()`);
    assert.equal(afterAdd.addButtons, 0, '加入后面仍可重复加入');
    assert.equal(afterAdd.declaredMarks, 3, '加入后未标注为已声明');

    // 10. 窄窗 560×480：不横向溢出
    await cdp.setViewport(560, 480);
    await sleep(400);
    const narrowForm = await cdp.evaluate('window.__ui.noHorizontalOverflow()');
    assert.equal(narrowForm.ok, true, `窄窗表单横向溢出：${JSON.stringify(narrowForm)}`);
    await cdp.screenshot('06-narrow-560x480');
    await cdp.setViewport(1280, 800);
    await sleep(300);

    // 11. 保存：协议面写库，默认面不变，模型列表与模型级归属保留
    assert.equal(await cdp.evaluate('window.__ui.clickByText("button", "保存更改")'), true, '未找到保存按钮');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("配置已保存")'), { label: '保存成功' });
    const saved = await cdp.evaluate('window.__ui.providerState("multi-face")');
    assert.equal(saved.faces.length, 3, '保存后协议面数量不对');
    assert.equal(
      saved.faces.map((f) => f.protocol).sort().join(','),
      'anthropic,openai-compatible,openai-responses',
      '保存后协议面内容不对',
    );
    assert.equal(saved.faces[0].protocol, 'anthropic', 'faces[0] 必须是默认面');
    assert.equal(saved.protocol, 'anthropic', '保存改动了默认面协议');
    assert.equal(saved.baseUrl, LOOPBACK_ANTHROPIC, '保存改动了默认面地址');
    const faceByProtocol = Object.fromEntries(saved.faces.map((f) => [f.protocol, f]));
    assert.equal(faceByProtocol['openai-compatible'].baseUrl, LOOPBACK, '兼供面地址被改动');
    assert.equal(faceByProtocol.anthropic.authMode, 'x-api-key', '默认面认证方式丢失');
    assert.equal(faceByProtocol['openai-responses'].authMode, 'bearer', '候选面未按协议补认证方式');
    assert.deepEqual(saved.models, ['face-a', 'face-b'], '保存改动了模型成员');
    assert.equal(saved.defaultModelId, 'face-a', '保存改动了默认模型');
    await cdp.screenshot('07-saved');

    // 12. 保存后详情回到可读协议胶囊与支持概况
    await waitFor(async () => cdp.evaluate('window.__ui.factValue("协议")'), { label: '详情回流' });
    const protocolFact = await cdp.evaluate('window.__ui.factValue("协议")');
    assert.ok(
      typeof protocolFact === 'string' &&
        protocolFact.includes('OpenAI') &&
        protocolFact.includes('Responses') &&
        protocolFact.includes('Anthropic'),
      `保存后协议行不对：${String(protocolFact)}`,
    );
    await cdp.screenshot('08-detail-after-save');

    // 13. 窄窗 560×480 详情：徽章与模型行不横向溢出
    await cdp.setViewport(560, 480);
    await sleep(400);
    const narrowDetail = await cdp.evaluate('window.__ui.noHorizontalOverflow()');
    assert.equal(narrowDetail.ok, true, `窄窗详情横向溢出：${JSON.stringify(narrowDetail)}`);
    await cdp.screenshot('09-narrow-detail-560x480');
    await cdp.setViewport(1280, 800);
    await sleep(300);

    // 14. 高级折叠移除兼供面：写库后该面消失，默认面与其余面保留
    assert.equal(await cdp.evaluate('window.__ui.clickByText("button", "编辑")'), true, '二次编辑入口失效');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("检测协议")'), { label: '二次编辑表单' });
    await cdp.evaluate(
      'window.__ui.press(window.__ui.detailsBySummary("高级：协议面地址")?.querySelector("summary"))',
    );
    await sleep(200);
    const removed = await cdp.evaluate(`(() => {
      const d = window.__ui.detailsBySummary('高级：协议面地址');
      if (!d) return false;
      const row = d.querySelector('#provider-face-openai-responses')?.closest('div');
      const btn = [...(row?.querySelectorAll('button') ?? [])].find((b) => b.textContent.trim() === '移除');
      return window.__ui.press(btn);
    })()`);
    assert.equal(removed, true, '兼供面移除按钮点不动');
    await waitFor(
      async () => cdp.evaluate('window.__ui.byText("p", "支持 OpenAI / Anthropic") !== null'),
      { label: '移除后支持行回落' },
    );
    assert.equal(await cdp.evaluate('window.__ui.clickByText("button", "保存更改")'), true, '移除后保存失效');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("配置已保存")'), { label: '移除后保存成功' });
    const afterRemove = await cdp.evaluate('window.__ui.providerState("multi-face")');
    assert.deepEqual(
      afterRemove.faces.map((f) => f.protocol).sort(),
      ['anthropic', 'openai-compatible'],
      '移除兼供面后协议面不对',
    );
    assert.equal(afterRemove.protocol, 'anthropic', '移除兼供面改动了默认面');
    await cdp.screenshot('10-after-face-remove');

    // 15. 大字号：支持行与成员徽章不裁切、不横向溢出
    await cdp.evaluate('window.__ui.clickByText("button", "外观")');
    await waitFor(async () => cdp.evaluate('window.__ui.bodyHas("界面字号")'), { label: '外观分区' });
    assert.equal(await cdp.evaluate('window.__ui.clickByLabel("界面字号")'), true, '未找到界面字号控件');
    await waitFor(async () => cdp.evaluate('window.__ui.menuItems() !== null'), { label: '字号菜单' });
    assert.equal(await cdp.evaluate('window.__ui.menuItem("20 px")'), true, '未能选到 20px 字号');
    await sleep(400);
    await cdp.evaluate('window.__ui.clickNavButton("供应商")');
    await waitFor(async () => cdp.evaluate('window.__ui.factValue("协议")'), { label: '大字号详情' });
    const largeFont = await cdp.evaluate('window.__ui.noHorizontalOverflow()');
    assert.equal(largeFont.ok, true, `大字号横向溢出：${JSON.stringify(largeFont)}`);
    const badgeVisible = await cdp.evaluate(`(() => {
      const el = window.__ui.labelStartsWith('face-a 的生效协议');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.right <= window.innerWidth + 1;
    })()`);
    assert.equal(badgeVisible, true, '大字号下协议徽章被裁切');
    await cdp.screenshot('11-large-font');

    console.log('[multi-protocol-ui] 真机验收全部通过：支持行/成员徽章写归属不丢面/检测候选区与加入/高级折叠默认收起与移除/窄窗 560×480/大字号/保存持久化。');
    console.log(`[multi-protocol-ui] 截图证据：${EVIDENCE_DIR}`);
  } catch (err) {
    try {
      if (cdp) await cdp.screenshot('failure');
    } catch {
      // ignore
    }
    if (childLog.trim()) {
      console.error(`[multi-protocol-ui][诊断] 桌面输出：${childLog.trim().slice(-800)}`);
    }
    throw err;
  } finally {
    if (cdp) cdp.close();
    if (child) killTree(child.pid);
    await sleep(300);
    await new Promise((resolve) => stub.close(resolve));
    // Windows 上 SQLite 句柄释放有延迟，临时目录清理失败不影响验收结论。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        break;
      } catch (err) {
        if (attempt === 4) {
          console.warn(`[multi-protocol-ui][清理] 临时目录未删除：${err?.code ?? err}`);
          break;
        }
        await sleep(400);
      }
    }
  }
}

await main();
process.exit(0);
