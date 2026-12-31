// GenUI 原生集成 G1 真机验收：围栏渲染 + 动作回传闭环。
// 预置含 dsh-ui 围栏的助手消息（确定性、零模型费用）；动作回传指向本地 mock 端点。
// 链路：CDP → 真实渲染层 → 移植协议层解析 → 原生组件 → action → bridge.send → mock。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(currentDir, '..', '..');
const require = createRequire(import.meta.url);
const electronExe = require('electron');
const storageModuleUrl = pathToFileURL(path.join(rootDir, 'out', 'core', 'sqlite-storage.js')).href;
const TEST_MARKER = '.jiushililu-test-dir';
const CDP_PORT = Number(process.env.JSLL_CDP_PORT ?? 9341);
const EVIDENCE_DIR = path.join(rootDir, 'evidence', 'genui-render');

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

const FENCE_BODY = JSON.stringify({
  title: '验收面板',
  items: [
    { type: 'stat', label: '任务数', value: '7', delta: '+2' },
    {
      type: 'table',
      columns: [{ key: 'name', label: '名称' }, { key: 'count', label: '数量' }],
      rows: [{ name: '甲', count: 3 }, { name: '乙', count: 1 }],
    },
    { type: 'callout', tone: 'success', content: '本地渲染正常' },
    { type: 'button', label: '刷新数据', action: 'refresh-data' },
    {
      type: 'quiz',
      question: 'GenUI 验收题：1+1=?',
      options: [
        { label: '2', correct: true, feedback: '回答正确' },
        { label: '3', correct: false },
      ],
    },
  ],
});

const ASSISTANT_CONTENT = `下面是界面：\n\n\`\`\`dsh-ui\n${FENCE_BODY}\n\`\`\`\n\n以上。`;

// G3：面板停靠围栏（panel:true）+ 可编辑表格 + 图表，与正文围栏分属不同消息。
const PANEL_FENCE_BODY = JSON.stringify({
  title: '生成界面面板',
  panel: true,
  items: [
    {
      type: 'table',
      columns: [{ key: 'name', label: '条目' }, { key: 'count', label: '数量' }],
      rows: [{ name: '甲', count: 3 }, { name: '乙', count: 1 }],
      editable: true,
      editAction: 'panel-edit',
      total: true,
    },
    {
      type: 'chart',
      data: [{ label: '一月', value: 12 }, { label: '二月', value: 20 }],
    },
  ],
});

const PANEL_ASSISTANT_CONTENT = `面板界面：\n\n\`\`\`dsh-ui\n${PANEL_FENCE_BODY}\n\`\`\`\n\n面板已就绪。`;

// G3：append 语义 —— 追加进同一面板，而不是新开一块。
const PANEL_APPEND_BODY = JSON.stringify({
  title: '生成界面面板',
  panel: true,
  append: true,
  items: [{ type: 'callout', tone: 'info', content: '追加的说明段落' }],
});

const APPEND_ASSISTANT_CONTENT = `追加：

\`\`\`dsh-ui
${PANEL_APPEND_BODY}
\`\`\`

已追加。`;

async function main() {
  for (const entry of ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html']) {
    assert.ok(fs.existsSync(path.join(rootDir, entry)), `缺少产物：${entry}（先 npm run build）`);
  }
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

  // 本地 mock 模型端点：接收动作回传触发的请求，返回最简 SSE。
  // 第 2 个及之后的对话请求故意放慢 1.8s：给「运行中触发的界面操作进队列」留出窗口。
  const mockRequests = [];
  let chatRequestCount = 0;
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      mockRequests.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url.includes('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
        return;
      }
      chatRequestCount += 1;
      const slow = chatRequestCount >= 2;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"已刷新"},"finish_reason":null}]}\n\n');
      if (slow) await sleep(1800);
      res.write('data: {"choices":[{"delta":{"content":""},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-genui-ui-'));
  const dataDir = path.join(tmpRoot, 'data');
  const storageDir = path.join(dataDir, 'storage');
  const workspaceDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_MARKER), 'genui-render\n', 'utf8');
  fs.writeFileSync(path.join(storageDir, TEST_MARKER), 'genui-render\n', 'utf8');

  const { SqliteStorage } = await import(storageModuleUrl);
  const storage = new SqliteStorage({ dataDir: storageDir, requireTestMarker: true });
  // id 用 deepseek：桌面测试模式凭证回退仅认 deepseek/default（app-runtime readTestEnvFallbackKey）。
  storage.saveProviderConfig({
    id: 'deepseek',
    name: 'Mock 端点',
    protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    defaultModelId: 'mock-model',
    models: ['mock-model'],
  });
  const session = storage.createSession({ title: 'GenUI 验收', workspaceRoot: workspaceDir });
  storage.close();

  // 预置已完成回合与含围栏的助手消息。
  const dbPath = path.join(storageDir, 'jiushililu.db');
  const raw = new DatabaseSync(dbPath);
  const now = new Date().toISOString();
  raw.prepare(
    'INSERT INTO turns (id, session_id, seq, status, provider_id, model_id, started_at, ended_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)',
  ).run('turn-genui', session.id, 'completed', 'deepseek', 'mock-model', now, now);
  raw.prepare(
    'INSERT INTO messages (id, session_id, turn_id, seq, role, content, status, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
  ).run('msg-user', session.id, 'turn-genui', 'user', '展示界面', 'completed', now, now);
  raw.prepare(
    'INSERT INTO messages (id, session_id, turn_id, seq, role, content, status, created_at, updated_at) VALUES (?, ?, ?, 2, ?, ?, ?, ?, ?)',
  ).run('msg-assistant', session.id, 'turn-genui', 'assistant', ASSISTANT_CONTENT, 'completed', now, now);
  // 第二轮：面板停靠围栏（panel:true 的表格 + 图表）。
  raw.prepare(
    'INSERT INTO turns (id, session_id, seq, status, provider_id, model_id, started_at, ended_at) VALUES (?, ?, 2, ?, ?, ?, ?, ?)',
  ).run('turn-panel', session.id, 'completed', 'deepseek', 'mock-model', now, now);
  raw.prepare(
    'INSERT INTO messages (id, session_id, turn_id, seq, role, content, status, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
  ).run('msg-panel-user', session.id, 'turn-panel', 'user', '生成面板', 'completed', now, now);
  raw.prepare(
    'INSERT INTO messages (id, session_id, turn_id, seq, role, content, status, created_at, updated_at) VALUES (?, ?, ?, 2, ?, ?, ?, ?, ?)',
  ).run('msg-panel-assistant', session.id, 'turn-panel', 'assistant', PANEL_ASSISTANT_CONTENT, 'completed', now, now);
  // 第三轮：append 围栏（同一面板追加一段说明）。
  raw.prepare(
    'INSERT INTO turns (id, session_id, seq, status, provider_id, model_id, started_at, ended_at) VALUES (?, ?, 3, ?, ?, ?, ?, ?)',
  ).run('turn-append', session.id, 'completed', 'deepseek', 'mock-model', now, now);
  raw.prepare(
    'INSERT INTO messages (id, session_id, turn_id, seq, role, content, status, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
  ).run('msg-append-user', session.id, 'turn-append', 'user', '追加内容', 'completed', now, now);
  raw.prepare(
    'INSERT INTO messages (id, session_id, turn_id, seq, role, content, status, created_at, updated_at) VALUES (?, ?, ?, 2, ?, ?, ?, ?, ?)',
  ).run('msg-append-assistant', session.id, 'turn-append', 'assistant', APPEND_ASSISTANT_CONTENT, 'completed', now, now);
  raw.close();

  const cleanEnv = { ...process.env };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_PATH']) {
    delete cleanEnv[k];
  }
  // 测试凭证回退：仅注入子进程环境，指向本地 mock，不触及真实端点。
  cleanEnv.JIUSHILILU_TEST_ENV_CREDENTIAL = '1';
  cleanEnv.DEEPSEEK_API_KEY = 'mock-test-key';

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

    const target = await waitFor(
      async () => {
        try {
          const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
          return list.find((t) => t.type === 'page' && !String(t.url).startsWith('devtools://')) ?? null;
        } catch {
          return null;
        }
      },
      { timeoutMs: 40000, label: 'CDP 目标' },
    );
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let seq = 0;
    const pending = new Map();
    ws.onmessage = (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    };
    const send = (method, params) =>
      new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
    const evaluate = async (expression) => {
      const reply = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
      const result = reply.result ?? {};
      if (result.exceptionDetails) {
        throw new Error(`求值异常：${JSON.stringify(result.exceptionDetails.exception?.description ?? result.exceptionDetails)}`);
      }
      return result.result?.value;
    };
    const screenshot = async (name) => {
      const reply = await send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(EVIDENCE_DIR, `${name}.png`), Buffer.from(reply.result.data, 'base64'));
    };
    cdp = { evaluate, screenshot, close: () => ws.close() };

    await waitFor(async () => evaluate('typeof window.jiushililu === "object" && !!window.jiushililu.getSettings'), { timeoutMs: 30000, label: '预加载桥' });
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(500);

    // 打开预置会话
    await evaluate(`(() => {
      const els = [...document.querySelectorAll('button, [role="button"], a, div, span')];
      const el = els.filter(e => e.textContent.trim() === 'GenUI 验收').pop();
      if (el) { el.click(); return true; }
      return false;
    })()`);
    await waitFor(async () => evaluate('document.body.innerText.includes("验收面板")'), { label: 'GenUI 块渲染' });

    // 断言原生渲染产出
    const blockCount = await evaluate('document.querySelectorAll("[data-genui-block]").length');
    assert.ok(blockCount >= 1, '未找到 GenUI 渲染块');
    const bodyText = await evaluate('document.body.innerText');
    assert.ok(bodyText.includes('任务数'), '缺少 stat 标签');
    assert.ok(bodyText.includes('7'), '缺少 stat 值');
    assert.ok(bodyText.includes('甲'), '缺少表格行');
    assert.ok(bodyText.includes('本地渲染正常'), '缺少 callout');
    assert.ok(bodyText.includes('刷新数据'), '缺少动作按钮');
    await screenshot('01-genui-rendered');

    // 动作回传闭环：点击按钮 → [genui-action] 用户消息 → mock 端点收到请求
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('[data-genui-block] button')].find(b => b.textContent.includes('刷新数据'));
      if (btn) { btn.click(); return true; }
      return false;
    })()`);
    await waitFor(async () => evaluate('document.body.innerText.includes("[genui-action]")'), { label: '动作用户消息' });
    // 外发审批：联网默认自动允许（设置项 networkAutoApprove 默认 true），
    // 审批卡只在用户显式关掉自动允许时出现。两条路径都要能走通，不能把「没卡」当失败。
    const approvalShown = await evaluate('document.body.innerText.includes("请求授权")');
    if (approvalShown) {
      await evaluate(`(() => {
        const btn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('批准此次执行'));
        if (btn) { btn.click(); return true; }
        return false;
      })()`);
    }
    await waitFor(async () => mockRequests.some((r) => r.url.includes('/chat/completions')), { label: 'mock 收到回传请求' });
    const sentBody = JSON.parse(mockRequests.find((r) => r.url.includes('/chat/completions')).body);
    const lastUser = [...sentBody.messages].reverse().find((m) => m.role === 'user');
    assert.ok(lastUser.content.includes('[genui-action]'), '回传消息缺少协议前缀');
    assert.ok(lastUser.content.includes('refresh-data'), '回传消息缺少动作名');
    assert.ok(lastUser.content.includes('"type":"button"'), '回传消息缺少 payload');
    // 教学注入：首条 system 消息含围栏契约。
    const systemMsg = sentBody.messages.find((m) => m.role === 'system');
    assert.ok(systemMsg, '缺少系统提示');
    assert.ok(systemMsg.content.includes('dsh-ui'), '系统提示缺少 GenUI 教学');
    await waitFor(async () => evaluate('document.body.innerText.includes("已刷新")'), { label: 'mock 回复渲染' });
    await screenshot('02-action-loop');

    // 测验本地判题（零往返）：点击正确选项 → 就地显示判分。
    const mockCountBeforeQuiz = mockRequests.length;
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('[data-genui-block] button')].find(b => b.textContent.trim() === '2');
      if (btn) { btn.click(); return true; }
      return false;
    })()`);
    await waitFor(async () => evaluate('document.body.innerText.includes("回答正确")'), { label: '测验本地判分' });
    assert.equal(mockRequests.length, mockCountBeforeQuiz, '本地判题不应触发模型往返');
    await screenshot('03-quiz-local');

    // ---- G3 面板停靠 ----
    // 1) panel:true 的围栏不进正文：正文里只有引用行，面板里才有表格。
    // 两个 panel 围栏（原始 + append）都登记了，但面板只有一个：append 是并入不是新开。
    const panelRefCount = await evaluate('document.querySelectorAll("[data-genui-panel-ref]").length');
    assert.equal(panelRefCount, 2, '正文应有两条面板引用行（原始 + 追加）');
    const appendMerged = await evaluate(`(() => {
      const dock = document.querySelector('[data-genui-dock]');
      if (!dock) return null;
      const text = dock.innerText;
      return { hasOriginal: text.includes('条目'), hasAppended: text.includes('追加的说明段落') };
    })()`);
    assert.ok(appendMerged !== null, 'append 后面板消失');
    assert.equal(appendMerged.hasOriginal, true, 'append 丢失了原有面板内容');
    assert.equal(appendMerged.hasAppended, true, 'append 内容没有并入同一面板');
    const dockCount = await evaluate('document.querySelectorAll("[data-genui-dock]").length');
    assert.equal(dockCount, 1, '面板停靠区应已打开');
    const panelText = await evaluate(
      `(() => { const el = document.querySelector('[data-genui-dock]'); return el ? el.innerText : ''; })()`,
    );
    assert.ok(panelText.includes('生成界面面板'), '面板缺少标题');
    assert.ok(panelText.includes('条目'), '面板缺少表格列');
    // 图表在面板里画出来（真实 SVG），正文里没有第二个可编辑表格。
    const panelSvgCount = await evaluate(
      `(() => { const el = document.querySelector('[data-genui-dock]'); return el ? el.querySelectorAll('svg').length : 0; })()`,
    );
    assert.ok(panelSvgCount >= 1, '面板缺少图表 SVG');
    assert.ok(
      !(await evaluate('document.body.innerText.includes("面板界面：\\n\\n生成界面面板")')),
      '面板围栏不应把整块界面渲染进正文',
    );
    await screenshot('04-panel-dock');

    // 2) 可编辑表格：改单元格 → 面板数据本地即时生效 + 编辑动作回传。
    // React 的 onBlur 走 focusout 委托，直接派发 blur 不会命中；这里用 Enter 提交，
    // 与用户真实操作路径一致（Enter 与失焦共用同一条 commitCell）。
    const mockCountBeforeEdit = mockRequests.length;
    const editApplied = await evaluate(`(() => {
      const input = document.querySelector('[data-genui-dock] input[aria-label="第 1 行 数量 单元格"]');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '9');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return true;
    })()`);
    assert.equal(editApplied, true, '未找到可编辑单元格');
    // 编辑回传：未运行时应直接发出（不等下一轮）。
    await waitFor(async () => mockRequests.length > mockCountBeforeEdit, { label: '编辑动作回传' });
    const editBody = JSON.parse(
      [...mockRequests].reverse().find((r) => r.url.includes('/chat/completions')).body,
    );
    const editUser = [...editBody.messages].reverse().find((m) => m.role === 'user');
    assert.ok(editUser.content.includes('[genui-action]'), '编辑回传缺少协议前缀');
    assert.ok(editUser.content.includes('panel-edit'), '编辑回传缺少 editAction');
    assert.ok(editUser.content.includes('"type":"table-edit"'), '编辑回传缺少表格数据');
    await screenshot('05-table-edit');

    // 3) 面板关闭后不残留空栏，引用行仍可再次打开。
    await evaluate(`(() => {
      const btn = document.querySelector('[data-genui-dock] button[aria-label="关闭生成界面面板"]');
      if (btn) { btn.click(); return true; }
      return false;
    })()`);
    await waitFor(async () => (await evaluate('document.querySelectorAll("[data-genui-dock]").length')) === 0, {
      label: '面板关闭',
    });
    await evaluate(`(() => {
      const ref = document.querySelector('[data-genui-panel-ref]');
      if (ref) { ref.click(); return true; }
      return false;
    })()`);
    await waitFor(async () => (await evaluate('document.querySelectorAll("[data-genui-dock]").length')) === 1, {
      label: '面板重新打开',
    });
    // 重新打开后用户改过的单元格值必须还在（不能静默退回原值）。
    const reopenedCell = await evaluate(
      `(() => { const el = document.querySelector('[data-genui-dock] input[aria-label="第 1 行 数量 单元格"]'); return el ? el.value : null; })()`,
    );
    assert.equal(reopenedCell, '9', `面板重开后编辑值丢失（实际 ${reopenedCell}）`);
    await screenshot('06-panel-reopen');

    // 4) 窄容器：面板转覆盖式，正文不被并排挤死。
    await send('Emulation.setDeviceMetricsOverride', { width: 720, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(400);
    const dockGeometry = await evaluate(`(() => {
      const dock = document.querySelector('[data-genui-dock]');
      if (!dock) return null;
      const body = dock.querySelector('.genui-dock-body');
      const main = document.querySelector('.genui-dock-main');
      const b = body ? body.getBoundingClientRect() : null;
      const m = main ? main.getBoundingClientRect() : null;
      return {
        bodyWidth: b ? Math.round(b.width) : 0,
        bodyLeft: b ? Math.round(b.left) : 0,
        mainWidth: m ? Math.round(m.width) : 0,
        scrimVisible: (() => {
          const scrim = dock.querySelector('.genui-dock-scrim');
          return scrim ? getComputedStyle(scrim).display !== 'none' : false;
        })(),
      };
    })()`);
    assert.ok(dockGeometry !== null, '窄容器下面板消失');
    // 覆盖式：面板本体受自身上限约束（<=440），遮罩可见，正文容器保持完整宽度。
    assert.ok(
      dockGeometry.scrimVisible,
      '窄容器下未出现覆盖式遮罩（说明仍在并排停靠）',
    );
    assert.ok(
      dockGeometry.bodyWidth <= 460,
      `窄容器下面板未转覆盖式（本体宽 ${dockGeometry.bodyWidth}）`,
    );
    assert.ok(
      dockGeometry.mainWidth >= 300,
      `窄容器下正文被挤到不可用宽度（${dockGeometry.mainWidth}）`,
    );
    await screenshot('07-panel-narrow');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(300);

    // ---- G3「下一轮自动续跑」 ----
    // 底层限制（如实）：模型生成中无法向同一轮注入用户消息，因此运行期的界面操作
    // 排队，等本轮结束后作为下一轮自动带上。这里验证两条属性：
    //   a) 运行期的操作不发出去，只进队列并给出如实提示；
    //   b) 本轮结束后，队列自动作为新请求发出（用户不点任何按钮）。
    await waitFor(
      async () => !(await evaluate(`!!document.querySelector('button[aria-label="停止生成"]')`)),
      { timeoutMs: 30000, label: '上一轮结束' },
    );
    const chatCountIdle = mockRequests.filter((r) => r.url.includes('/chat/completions')).length;
    // 触发一次慢请求（mock 对本轮之后的所有对话请求延迟 1.8s），让「运行期」窗口足够长。
    await evaluate(`(() => {
      const btn = [...document.querySelectorAll('[data-genui-block] button')].find(b => b.textContent.includes('刷新数据'));
      if (btn) { btn.click(); return true; }
      return false;
    })()`);
    await waitFor(
      async () => evaluate(`!!document.querySelector('button[aria-label="停止生成"]')`),
      { label: '本轮进入运行态' },
    );
    const chatCountRunning = mockRequests.filter((r) => r.url.includes('/chat/completions')).length;
    // 运行中编辑表格：应进队列，而不是立刻发请求。
    const queuedEdit = await evaluate(`(() => {
      const input = document.querySelector('[data-genui-dock] input[aria-label="第 2 行 数量 单元格"]');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, '5');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      return true;
    })()`);
    assert.equal(queuedEdit, true, '运行期未找到可编辑单元格');
    await waitFor(
      async () => evaluate('document.body.innerText.includes("本轮结束后自动续跑")'),
      { label: '队列提示行' },
    );
    // a) 运行期的编辑没有额外发起请求。
    assert.equal(
      mockRequests.filter((r) => r.url.includes('/chat/completions')).length,
      chatCountRunning,
      '运行期操作不应立刻发起模型请求',
    );
    await screenshot('08-queue-notice');
    // b) 等本轮结束，队列自动续跑（此后不点任何按钮）。
    await waitFor(
      async () => !(await evaluate(`!!document.querySelector('button[aria-label="停止生成"]')`)),
      { timeoutMs: 30000, label: '本轮结束' },
    );
    await waitFor(
      async () => mockRequests.filter((r) => r.url.includes('/chat/completions')).length > chatCountRunning,
      { timeoutMs: 30000, label: '队列自动续跑发出' },
    );
    const autoBody = JSON.parse(
      [...mockRequests].reverse().find((r) => r.url.includes('/chat/completions')).body,
    );
    const autoUser = [...autoBody.messages].reverse().find((m) => m.role === 'user');
    assert.ok(autoUser.content.includes('[genui-action]'), '续跑消息缺少协议前缀');
    assert.ok(autoUser.content.includes('panel-edit'), '续跑消息缺少被排队的编辑动作');
    assert.ok(
      mockRequests.filter((r) => r.url.includes('/chat/completions')).length > chatCountIdle + 1,
      '续跑请求未发出',
    );
    // 队列提示消失、续跑消息进时间线：确认用户可见侧真的收到了。
    await waitFor(
      async () => !(await evaluate('document.body.innerText.includes("本轮结束后自动续跑")')),
      { label: '队列提示清空' },
    );
    await waitFor(
      async () => evaluate('document.body.innerText.includes("[genui-action] panel-edit")'),
      { label: '续跑消息进入时间线' },
    );
    await screenshot('09-auto-continue');

    // ---- G3 与右工作台并存 ----
    // 两者是两个停靠区，同时出现时最窄的那一档必须仍能用：容器查询会把 GenUI 面板
    // 转成覆盖式，正文保持可用宽度。这里在 900×720（项目窄窗参考尺寸）下核对。
    await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 720, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    const openedWorkbench = await evaluate(`(() => {
      const btn = document.querySelector('button[aria-label="打开工作台"]');
      if (btn) { btn.click(); return true; }
      return false;
    })()`);
    assert.equal(openedWorkbench, true, '未找到工作台开关');
    await sleep(700);
    const coexistence = await evaluate(`(() => {
      const main = document.querySelector('.genui-dock-main');
      const dockBody = document.querySelector('.genui-dock-body');
      const scrim = document.querySelector('.genui-dock-scrim');
      const composer = document.querySelector('.composer-surface');
      const m = main ? main.getBoundingClientRect() : null;
      return {
        mainWidth: m ? Math.round(m.width) : 0,
        dockBodyWidth: dockBody ? Math.round(dockBody.getBoundingClientRect().width) : 0,
        scrimVisible: scrim ? getComputedStyle(scrim).display !== 'none' : false,
        composerWidth: composer ? Math.round(composer.getBoundingClientRect().width) : 0,
        hasWorkbench: document.body.innerText.includes('新标签页') || !!document.querySelector('[aria-label="工作台"]'),
      };
    })()`);
    // 面板与工作台同屏时：面板转覆盖式，正文容器（含输入台）仍有可用宽度。
    assert.ok(coexistence.scrimVisible, '工作台同屏时 GenUI 面板未转覆盖式');
    assert.ok(
      coexistence.mainWidth >= 300,
      `工作台同屏时对话区被挤到不可用宽度（${coexistence.mainWidth}）`,
    );
    assert.ok(
      coexistence.composerWidth >= 240,
      `工作台同屏时输入台被挤到不可用宽度（${coexistence.composerWidth}）`,
    );
    // 覆盖式面板不得压住输入台：用户开着面板也要能继续输入。
    const composerCovered = await evaluate(`(() => {
      const dock = document.querySelector('.genui-dock-body');
      const composer = document.querySelector('.composer-surface');
      if (!dock || !composer) return null;
      const d = dock.getBoundingClientRect();
      const c = composer.getBoundingClientRect();
      const overlap = Math.min(d.bottom, c.bottom) - Math.max(d.top, c.top);
      return { overlap: Math.round(overlap), dockBottom: Math.round(d.bottom), composerTop: Math.round(c.top) };
    })()`);
    assert.ok(composerCovered !== null, '未找到面板或输入台');
    assert.ok(
      composerCovered.overlap <= 0,
      `覆盖式面板压住了输入台（重叠 ${composerCovered.overlap}px）`,
    );
    await screenshot('10-workbench-coexist');

    // 最小窗口尺寸（560×480）是应用允许的最窄档：面板必须仍然可用，
    // 输入台必须仍露在外面（覆盖式不得压住它）。
    await send('Emulation.setDeviceMetricsOverride', { width: 560, height: 480, deviceScaleFactor: 1, mobile: false });
    await sleep(600);
    const minimum = await evaluate(`(() => {
      const dock = document.querySelector('.genui-dock-body');
      const composer = document.querySelector('.composer-surface');
      const main = document.querySelector('.genui-dock-main');
      const r = (el) => { if (!el) return null; const b = el.getBoundingClientRect(); return { top: Math.round(b.top), bottom: Math.round(b.bottom), width: Math.round(b.width) }; };
      const d = r(dock); const c = r(composer); const m = r(main);
      return {
        dock: d, composer: c, main: m,
        overlap: d && c ? Math.round(Math.min(d.bottom, c.bottom) - Math.max(d.top, c.top)) : null,
      };
    })()`);
    assert.ok(minimum.dock !== null, '560×480 下面板消失');
    assert.ok(minimum.composer !== null, '560×480 下输入台消失');
    assert.ok(
      minimum.overlap !== null && minimum.overlap <= 0,
      `560×480 下覆盖式面板压住输入台（重叠 ${minimum.overlap}px）`,
    );
    assert.ok(
      minimum.dock.width <= 460,
      `560×480 下面板宽度异常（${minimum.dock.width}）`,
    );
    await screenshot('11-minimum-window');
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    // 收尾：关掉工作台，恢复窗口尺寸。
    await evaluate(`(() => {
      const btn = document.querySelector('button[aria-label="收起工作台"], button[aria-label="关闭工作台"]');
      if (btn) { btn.click(); return true; }
      return false;
    })()`);
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(300);

    console.log(
      '[genui-render] G1/G2/G3 真机验收通过：围栏原生渲染 + 动作回传闭环 + 教学注入 + 测验本地判题（零往返）'
        + ' + 面板停靠（正文只留引用行 / 关闭不留空栏 / 重开保留编辑 / 窄容器转覆盖式）'
        + ' + 可编辑表格回传 + 运行期操作排队并在下一轮自动续跑。',
    );
    console.log(`[genui-render] 截图证据：${EVIDENCE_DIR}`);
  } catch (err) {
    try { if (cdp) await cdp.screenshot('failure'); } catch { /* ignore */ }
    if (childLog.trim()) console.error(`[genui-render][诊断] ${childLog.trim().slice(-800)}`);
    throw err;
  } finally {
    if (cdp) cdp.close();
    if (child) killTree(child.pid);
    mock.close();
    await sleep(300);
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  }
}

await main();
process.exit(0);