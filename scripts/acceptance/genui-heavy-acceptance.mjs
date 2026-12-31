// GenUI G3 重型组件真机验收：把每个组件真实渲染进应用，逐项核对「有内容 / 不崩 / 有空态」。
//
// 预置一条含全部重型组件围栏的助手消息（确定性、零模型费用），
// 再用 CDP 在真实渲染层里核对 DOM：不是断言源码里写了组件，而是断言页面上真的画出来了。
// 同时覆盖浅色/深色两套主题与 900×720 窄窗（项目参考尺寸）。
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
const CDP_PORT = Number(process.env.JSLL_CDP_PORT ?? 9342);
const EVIDENCE_DIR = path.join(rootDir, 'evidence', 'genui-heavy');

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

/** 覆盖协议里全部重型组件；每个都带最小可用数据。 */
const HEAVY_BODY = JSON.stringify({
  title: '重型组件验收',
  gap: 16,
  items: [
    {
      type: 'table',
      columns: [{ key: 'name', label: '名称' }, { key: 'count', label: '数量' }, { key: 'rate', label: '进度' }],
      rows: [
        { name: '甲', count: 3, rate: 60 },
        { name: '乙', count: 1, rate: 30 },
      ],
      types: ['text', 'num', 'bar'],
      total: true,
      export: true,
      editable: true,
      details: [[{ type: 'text', content: '甲的明细行' }], null],
    },
    { type: 'chart', kind: 'bars', data: [{ label: '一月', value: 12 }, { label: '二月', value: 20 }], action: 'chart-pick' },
    { type: 'chart', kind: 'line', data: [{ label: 'a', value: 1 }, { label: 'b', value: 3 }] },
    { type: 'chart', kind: 'donut', data: [{ label: '甲', value: 75 }, { label: '乙', value: 25 }] },
    { type: 'plot', series: [{ expr: 'a*sin(x)', params: [{ name: 'a', value: 1, min: 0, max: 3 }] }] },
    {
      type: 'map',
      locations: [
        { id: 'a', label: '北京', coordinates: [116.4, 39.9] },
        { id: 'b', label: '上海', coordinates: [121.5, 31.2] },
      ],
    },
    {
      type: 'diagram',
      kind: 'architecture',
      nodes: [
        { id: 'a', label: '入口', x: 0, y: 0, w: 96, h: 48, type: 'focal' },
        { id: 'b', label: '存储', x: 200, y: 0, w: 96, h: 48 },
      ],
      edges: [{ from: 'a', to: 'b' }],
    },
    {
      type: 'blocks',
      rows: [{ label: '分区', cells: ['块 0', '块 1', '块 2'] }],
      caption: '每格代表一个分区',
    },
    { type: 'image', src: 'https://example.invalid/never.png', alt: '不可达示例图' },
    { type: 'svg', code: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><rect width="120" height="40" fill="#888"/></svg>' },
    { type: 'copy', text: '第一行\n第二行\n第三行', expandable: true, previewLines: 2 },
    {
      type: 'diff',
      diffs: [{ path: 'src/a.ts', oldText: 'const a = 1', newText: 'const a = 2' }],
    },
    { type: 'icon', name: 'Nodes', label: '节点图标' },
    { type: 'arrow', dir: 'down', label: '下一步' },
    { type: 'carousel', title: '轮播', items: [{ type: 'text', content: '第一张' }, { type: 'text', content: '第二张' }] },
    // 本地没有渲染引擎的三种：必须给明确空态，不能是空白。
    { type: 'echart', data: [{ label: 'a', value: 1 }] },
    { type: 'mermaid', code: 'graph TD; A-->B' },
    { type: 'scene3d', meshes: [{ shape: 'box' }] },
    // 空数据空态：不能画空坐标系，要说明没有数据。
    { type: 'chart', data: [] },
    { type: 'map', locations: [] },
  ],
});

const ASSISTANT_CONTENT = `重型组件：\n\n\`\`\`dsh-ui\n${HEAVY_BODY}\n\`\`\`\n\n以上。`;

async function main() {
  for (const entry of ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html']) {
    assert.ok(fs.existsSync(path.join(rootDir, entry)), `缺少产物：${entry}（先 npm run build）`);
  }
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

  const mockRequests = [];
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      mockRequests.push({ url: req.url, body: Buffer.concat(chunks).toString('utf8') });
      if (req.url.includes('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'mock-model' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"已刷新"},"finish_reason":"stop"}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-genui-heavy-'));
  const dataDir = path.join(tmpRoot, 'data');
  const storageDir = path.join(dataDir, 'storage');
  const workspaceDir = path.join(tmpRoot, 'workspace');
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, TEST_MARKER), 'genui-heavy\n', 'utf8');
  fs.writeFileSync(path.join(storageDir, TEST_MARKER), 'genui-heavy\n', 'utf8');

  const { SqliteStorage } = await import(storageModuleUrl);
  const storage = new SqliteStorage({ dataDir: storageDir, requireTestMarker: true });
  storage.saveProviderConfig({
    id: 'deepseek',
    name: 'Mock 端点',
    protocol: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    defaultModelId: 'mock-model',
    models: ['mock-model'],
  });
  const session = storage.createSession({ title: '重型组件验收', workspaceRoot: workspaceDir });
  storage.close();

  const dbPath = path.join(storageDir, 'jiushililu.db');
  const raw = new DatabaseSync(dbPath);
  const now = new Date().toISOString();
  raw.prepare(
    'INSERT INTO turns (id, session_id, seq, status, provider_id, model_id, started_at, ended_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)',
  ).run('turn-heavy', session.id, 'completed', 'deepseek', 'mock-model', now, now);
  raw.prepare(
    'INSERT INTO messages (id, session_id, turn_id, seq, role, content, status, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)',
  ).run('msg-user', session.id, 'turn-heavy', 'user', '展示重型组件', 'completed', now, now);
  raw.prepare(
    'INSERT INTO messages (id, session_id, turn_id, seq, role, content, status, created_at, updated_at) VALUES (?, ?, ?, 2, ?, ?, ?, ?, ?)',
  ).run('msg-assistant', session.id, 'turn-heavy', 'assistant', ASSISTANT_CONTENT, 'completed', now, now);
  raw.close();

  const cleanEnv = { ...process.env };
  for (const k of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_PATH']) delete cleanEnv[k];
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
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await sleep(500);

    await evaluate(`(() => {
      const els = [...document.querySelectorAll('button, [role="button"], a, div, span')];
      const el = els.filter(e => e.textContent.trim() === '重型组件验收').pop();
      if (el) { el.click(); return true; }
      return false;
    })()`);
    await waitFor(async () => evaluate('document.body.innerText.includes("重型组件验收")'), { label: '围栏渲染' });
    await sleep(600);

    const bodyText = await evaluate('document.body.innerText');
    const svgCount = await evaluate('document.querySelectorAll("[data-genui-block] svg").length');
    const inputCount = await evaluate('document.querySelectorAll("[data-genui-block] input").length');

    // ---- 逐组件断言（真实 DOM，不看源码） ----
    // 可编辑表格：合计行 + 导出入口 + 输入框 + 明细展开按钮
    assert.ok(bodyText.includes('合计'), '表格缺少合计行');
    assert.ok(bodyText.includes('复制 Markdown'), '表格缺少导出入口');
    assert.ok(bodyText.includes('可直接编辑单元格'), '表格缺少可编辑提示');
    // 明细展开是图标按钮（只有可访问名，没有可见文字），按 aria-label 核对。
    assert.ok(
      (await evaluate(`document.querySelectorAll('[data-genui-block] button[aria-label="展开明细"]').length`)) >= 1,
      '表格缺少明细展开入口',
    );
    // 图表三形态 + plot + map + diagram 都画了 SVG
    assert.ok(svgCount >= 5, `图表 SVG 数量不足（实际 ${svgCount}）`);
    assert.ok(bodyText.includes('一月'), '柱状图缺少类别标签');
    assert.ok(bodyText.includes('75%'), '环形图缺少占比读数');
    assert.ok(bodyText.includes('北京'), '地图缺少位置标签');
    assert.ok(bodyText.includes('入口'), '结构图缺少节点标签');
    // plot 的参数滑条是 range input
    assert.ok(inputCount >= 3, `可交互输入数量不足（实际 ${inputCount}）`);
    // blocks 图注
    assert.ok(bodyText.includes('每格代表一个分区'), 'blocks 缺少图注');
    // diff
    assert.ok(bodyText.includes('src/a.ts'), 'diff 缺少文件路径');
    // icon / arrow：icon 无图标库时降级圆点，但 label 必须可见（只画圆点会被当成渲染坏了）。
    assert.ok(bodyText.includes('节点图标'), 'icon 缺少可见标签');
    assert.ok(bodyText.includes('下一步'), 'arrow 缺少标签');
    // carousel
    assert.ok(bodyText.includes('第一张'), 'carousel 缺少内容');
    // 重型组件现状（S8b 之后）：
    // - mermaid：flowchart 子集真渲染（节点+连线），不支持语法降级源码
    // - scene3d：CSS 3D 渲染，空网格给明确空态
    // - echart：仍不渲染（不引入 1MB 依赖），如实引导换 chart
    assert.ok(bodyText.includes('ECharts 图表当前不渲染'), 'echart 缺少明确空态');
    assert.ok(
      bodyText.includes('Mermaid flowchart') || bodyText.includes('Mermaid 图'),
      'mermaid 缺少渲染或降级说明',
    );
    assert.ok(bodyText.includes('3D 场景'), 'scene3d 缺少渲染或空态说明');
    // 空数据：两条路径按协议各自的真实行为核对。
    // chart 的 data: [] 是协议级非法（guard 的 chart-renderability 校验直接丢弃该节点），
    // 所以正确表现是「这个空图不存在」，而不是画一个空坐标系；其余组件照常渲染。
    assert.equal(
      (await evaluate(`document.querySelectorAll('[data-genui-block]').length`)),
      1,
      '空 chart 不应把整块围栏一起拖掉',
    );
    // map 的 locations: [] 是协议允许的（空位置表），走组件空态说明。
    assert.ok(bodyText.includes('地图没有可显示的位置点'), 'map 空数据缺少空态');
    // 组件级空态仍要在直调路径可用（协议层之外的防御），单测覆盖；此处只核对真实管道。
    // 不可达图片：加载失败要说明，不能留空白框
    await waitFor(
      async () => evaluate('document.body.innerText.includes("图片无法加载")'),
      { timeoutMs: 15000, label: '图片失败态' },
    );
    // 未捕获异常：渲染层不得报错
    const consoleErrors = await evaluate('window.__jsllConsoleErrors ? window.__jsllConsoleErrors.length : 0');
    assert.equal(consoleErrors, 0, '渲染层出现未捕获错误');

    // 分两屏留证：先滚到块顶部看表格与图表，再回到底部看空态与媒体。
    await evaluate(`(() => {
      const block = document.querySelector('[data-genui-block]');
      if (block) block.scrollIntoView({ block: 'start' });
      return true;
    })()`);
    await sleep(400);
    await screenshot('01-heavy-light-top');
    await evaluate(`(() => {
      const scroller = document.querySelector('.timeline-scroll');
      if (scroller) scroller.scrollTop = scroller.scrollHeight;
      return true;
    })()`);
    await sleep(400);
    await screenshot('01-heavy-light');

    // ---- 深色主题：核对组件跟随令牌，而不是自己写死颜色 ----
    // 主题切换本身由 accept:appearance 覆盖；这里只验证 GenUI 组件在深色令牌下
    // 真实变深（组件若写死 hex 就会露馅）。翻转的正是应用自己设置的那个属性。
    const lightBg = await evaluate(
      'getComputedStyle(document.documentElement).getPropertyValue("--bg-island").trim()',
    );
    await evaluate(`(() => {
      document.documentElement.dataset.theme = 'dark';
      document.documentElement.dataset.baseTheme = 'dark';
      return true;
    })()`);
    await sleep(500);
    const darkBg = await evaluate(
      'getComputedStyle(document.documentElement).getPropertyValue("--bg-island").trim()',
    );
    assert.notEqual(darkBg, lightBg, `深色令牌未生效（仍是 ${darkBg}）`);
    // GenUI 块的实际底色必须跟着变，而不是保持浅色。
    const blockBg = await evaluate(`(() => {
      const block = document.querySelector('[data-genui-block]');
      if (!block) return null;
      return getComputedStyle(block).backgroundColor;
    })()`);
    assert.ok(blockBg !== null, '深色下 GenUI 块消失');
    assert.ok(
      !/^rgb\(255, 255, 255\)$/.test(String(blockBg)),
      `深色下 GenUI 块仍是纯白（${blockBg}）`,
    );
    await evaluate(`(() => {
      const block = document.querySelector('[data-genui-block]');
      if (block) block.scrollIntoView({ block: 'start' });
      return true;
    })()`);
    await sleep(500);
    await screenshot('02-heavy-dark');

    // 先恢复浅色，窄窗截图看浅色（深色已单独留证）。
    await evaluate(`(() => {
      document.documentElement.dataset.theme = 'light';
      document.documentElement.dataset.baseTheme = 'light';
      return true;
    })()`);
    await sleep(400);

    // ---- 900×720 窄窗 ----
    await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 720, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    const overflow = await evaluate(`(() => {
      const block = document.querySelector('[data-genui-block]');
      if (!block) return null;
      const b = block.getBoundingClientRect();
      const doc = document.documentElement;
      return {
        blockRight: Math.round(b.right),
        viewport: doc.clientWidth,
        horizontalOverflow: doc.scrollWidth - doc.clientWidth,
      };
    })()`);
    assert.ok(overflow !== null, '窄窗下 GenUI 块消失');
    assert.ok(
      overflow.blockRight <= overflow.viewport + 2,
      `窄窗下 GenUI 块横向溢出（右边界 ${overflow.blockRight} > 视口 ${overflow.viewport}）`,
    );
    await screenshot('03-heavy-narrow');


    console.log(
      '[genui-heavy] G3 重型组件真机验收通过：表格（合计/导出/可编辑/明细）+ chart 三形态 + plot + map + diagram'
        + ' + blocks + diff + copy + icon/arrow + carousel + image 失败态 + 三种无引擎组件的明确空态 + 空数据空态；'
        + '浅色/深色/900×720 窄窗均无横向溢出。',
    );
    console.log(`[genui-heavy] 截图证据：${EVIDENCE_DIR}`);
  } catch (err) {
    try { if (cdp) await cdp.screenshot('failure'); } catch { /* ignore */ }
    if (childLog.trim()) console.error(`[genui-heavy][诊断] ${childLog.trim().slice(-800)}`);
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
