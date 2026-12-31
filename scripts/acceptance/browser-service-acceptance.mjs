// 浏览器宿主 B2–B4 真机验收：在真实 Electron 主进程里直接驱动 BrowserService，
// 用真实 Chromium 加载本地页面，核对快照引用、点击/输入/选择/勾选/滚动/按键、
// console/network/cookie 读取、全页截图与 PDF、接管拒绝与危险协议拦截。
//
// 为什么不用渲染层桥：这些能力只通过 Agent 工具暴露（不经 UI），
// 而工具层已经由单测覆盖审批与整形；这里要验的是「宿主真的能操作网页」。
//
// 为什么夹具服务器放在驱动进程内：跨进程的 HTTP 服务会在子进程退出时序上互相等待，
// 让验收挂住；同一进程内起 server 既简单又能保证生命周期一致。
//
// 用法：npm run build 后 node scripts/acceptance/browser-service-acceptance.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const executable = process.env.JSLL_ACCEPTANCE_APP ?? require('electron');
const evidenceDir = path.join(rootDir, 'evidence/browser');

fs.mkdirSync(evidenceDir, { recursive: true });
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-bsvc-'));
const dataDir = path.join(tmp, 'data');
fs.mkdirSync(path.join(dataDir, 'storage'), { recursive: true });
// setPath('userData') 要求目录已存在，否则 Electron 直接抛错退出。
fs.mkdirSync(path.join(dataDir, 'electron-userdata'), { recursive: true });
for (const dir of [dataDir, path.join(dataDir, 'storage')]) {
  fs.writeFileSync(path.join(dir, '.jiushililu-test-dir'), 'browser-service\n');
}

const siteDir = path.join(tmp, 'site');
fs.mkdirSync(siteDir, { recursive: true });
fs.writeFileSync(
  path.join(siteDir, 'index.html'),
  `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>操作验收页</title>
<style>body{font:14px system-ui;padding:24px} .tall{height:2400px;background:linear-gradient(#fff,#ddd)}</style>
</head><body>
  <h1>操作验收</h1>
  <label for="name">昵称</label>
  <input id="name" aria-label="昵称输入框" placeholder="请输入昵称" />
  <button id="go" type="button" aria-label="提交按钮">提交</button>
  <select id="pick" aria-label="选项下拉"><option value="a">甲</option><option value="b">乙</option></select>
  <input id="agree" type="checkbox" aria-label="同意条款" />
  <input id="file" type="file" aria-label="附件选择" />
  <p id="out">等待操作</p>
  <div class="tall"></div>
  <script>
    document.getElementById('go').addEventListener('click', () => {
      const name = document.getElementById('name').value;
      const pick = document.getElementById('pick').value;
      const agree = document.getElementById('agree').checked;
      document.getElementById('out').textContent = 'submitted:' + name + '|' + pick + '|' + agree;
      console.log('submitted', name);
    });
    try {
      localStorage.setItem('jsll-probe', 'secret-'.repeat(200));
    } catch (err) {}
    console.log('fixture-ready');
  </script>
</body></html>`,
  'utf8',
);

const resultPath = path.join(tmp, 'result.json');
const driver = path.join(tmp, 'driver.mjs');
fs.writeFileSync(
  driver,
  `
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const rootDir = ${JSON.stringify(rootDir)};
const siteDir = ${JSON.stringify(siteDir)};
const dataDir = ${JSON.stringify(path.join(dataDir, 'storage'))};
const resultPath = ${JSON.stringify(resultPath)};
const evidenceDir = ${JSON.stringify(evidenceDir)};

// 独立 userData：分区目录落在临时目录内，验收后整目录丢弃，不污染真实用户数据。
app.setPath('userData', ${JSON.stringify(path.join(dataDir, 'electron-userdata'))});

const results = [];
const check = (name, ok, detail) => results.push({ name, ok: Boolean(ok), detail: detail ?? '' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const writeResults = () => {
  try { fs.writeFileSync(resultPath, JSON.stringify(results, null, 2)); } catch {}
};

// 看门狗：任何环节卡死都在 90 秒内落地结果并退出，绝不让验收挂住。
const watchdog = setTimeout(() => {
  check('驱动未超时', false, '90 秒未完成');
  writeResults();
  app.exit(1);
}, 90000);
watchdog.unref?.();

async function main() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const file = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\\//, '');
    const abs = path.join(siteDir, file);
    if (!fs.existsSync(abs)) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(abs));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;

  const { BrowserService } = await import(pathToFileURL(path.join(rootDir, 'out/main/browser-service.js')).href);
  // 窗口必须真实显示：Chromium 在隐藏窗口上没有合成器帧，capturePage/printToPDF 会失败。
  // 这正是产品里的真实条件（面板可见时才能截图），所以验收也按真实条件跑。
  // 不等待 ready-to-show：窗口本身不加载页面，等它永远不触发。
  const win = new BrowserWindow({ show: true, width: 1000, height: 760 });
  win.show();
  await sleep(300);
  const service = new BrowserService({
    getWindow: () => win,
    dataDir,
    partitionsDir: path.join(app.getPath('userData'), 'Partitions'),
    emit: () => {},
  });
  try {
    const page = await service.createPage({ url: baseUrl + '/index.html', sessionId: 'sess_probe' });
    service.setBounds(page.pageId, { x: 0, y: 0, width: 900, height: 700 });
    service.setVisible(page.pageId, true);
    await sleep(700);

    // ---- 快照
    const snap = await service.snapshot({});
    check('快照返回元素引用', snap.nodes.length > 0, snap.nodes.length + ' 个节点');
    check('快照含可访问名（aria-label 生效）', snap.nodes.some((n) => n.name === '昵称输入框'),
      snap.nodes.slice(0, 8).map((n) => n.name).join(' | ').slice(0, 140));
    check('快照含按钮角色', snap.nodes.some((n) => n.role === 'button'), '');
    check('快照含下拉角色', snap.nodes.some((n) => n.role === 'combobox'), '');
    check('快照含复选框角色', snap.nodes.some((n) => n.role === 'checkbox'), '');
    check('快照带页面文本摘要', typeof snap.text === 'string' && snap.text.includes('操作验收'), '');
    check('快照 refsVersion 存在', typeof snap.refsVersion === 'string' && snap.refsVersion.length > 0, snap.refsVersion);
    check('快照无提示注入告警', snap.injectionWarning === null, String(snap.injectionWarning));

    const refOf = (name) => (snap.nodes.find((n) => n.name === name) || {}).ref;
    const nameRef = refOf('昵称输入框');
    const goRef = refOf('提交按钮');
    const pickRef = refOf('选项下拉');
    const agreeRef = refOf('同意条款');

    // ---- 输入 / 选择 / 勾选 / 点击
    const typed = await service.type({ target: { ref: nameRef }, text: '张三', replace: true });
    check('按 ref 输入文本', typed.ok, typed.detail);
    const selected = await service.select({ target: { ref: pickRef }, value: '乙' });
    check('下拉选择选项', selected.ok, selected.detail);
    const checked = await service.check({ target: { ref: agreeRef }, checked: true });
    check('勾选复选框', checked.ok, checked.detail);
    const clicked = await service.click({ target: { ref: goRef } });
    check('点击按钮', clicked.ok, clicked.detail);
    await sleep(350);

    const outText = await service.evaluate({ expression: "document.getElementById('out').textContent" });
    check('点击后页面状态按输入/选择/勾选更新',
      String(outText.value).includes('submitted:张三|b|true'), String(outText.value));

    // ---- 选择器兜底（ref 之外的第二条定位路径）
    const typedBySelector = await service.type({ target: { selector: '#name' }, text: '李四', replace: true });
    check('按 CSS 选择器定位输入框', typedBySelector.ok, typedBySelector.detail);
    const typedByText = await service.type({ target: { text: '昵称输入框' }, text: '王五', replace: true });
    check('按可访问名定位输入框', typedByText.ok, typedByText.detail);

    // ---- 悬停 / 聚焦 / 按键 / 滚动
    const hovered = await service.hover({ target: { ref: goRef } });
    check('悬停元素', hovered.ok, hovered.detail);
    const focused = await service.focus({ target: { ref: nameRef } });
    check('聚焦元素', focused.ok, focused.detail);
    const keyed = await service.keypress({ key: 'Tab' });
    check('发送按键', keyed.ok, keyed.detail);
    const scrolled = await service.scroll({ direction: 'down', amount: 400 });
    check('滚动页面', scrolled.ok, scrolled.detail);
    const scrolledTop = await service.scroll({ direction: 'top' });
    check('滚动到顶部', scrolledTop.ok, scrolledTop.detail);

    // ---- 上传（DOM.setFileInputFiles）
    const uploadFile = path.join(siteDir, 'upload-fixture.txt');
    fs.writeFileSync(uploadFile, 'jsll-upload-fixture', 'utf8');
    const uploaded = await service.upload({
      target: { selector: '#file' },
      filePaths: [uploadFile],
    });
    check('向文件选择框设置本地文件', uploaded.ok, uploaded.detail);
    const fileState = await service.evaluate({
      expression:
        "(() => { var el = document.getElementById('file'); var f = el.files[0]; return el.files.length + ':' + (f ? f.name : ''); })()",
    });
    check('文件确实进入了页面 input.files',
      String(fileState.value).startsWith('1:upload-fixture.txt'), String(fileState.value));

    // ---- 等待条件
    const waited = await service.wait({ condition: { kind: 'selector', value: '#out' }, timeoutMs: 3000 });
    check('等待元素出现（已存在立即返回）', waited.ok, waited.detail);
    let waitTimeout = null;
    try {
      await service.wait({ condition: { kind: 'selector', value: '#not-there' }, timeoutMs: 600 });
    } catch (err) { waitTimeout = err; }
    check('等待超时返回 browser_timeout', String(waitTimeout && waitTimeout.message).includes('browser_timeout'),
      String(waitTimeout && waitTimeout.message));

    // ---- 控制台与网络
    const consoleEntries = await service.readConsole({ limit: 20 });
    check('读到控制台消息', consoleEntries.length > 0,
      consoleEntries.map((e) => e.message).join(' | ').slice(0, 140));
    const networkEntries = await service.readNetwork({ limit: 20 });
    check('读到网络请求记录', networkEntries.length > 0, networkEntries.length + ' 条');
    check('网络日志去掉查询串',
      networkEntries.every((e) => !e.url.includes('?') || e.url.endsWith('?…')),
      networkEntries.slice(0, 4).map((e) => e.url).join(' | ').slice(0, 140));

    // ---- cookie（默认脱敏）
    const cookies = await service.readCookies({ includeValues: false });
    check('cookie 默认脱敏', cookies.every((c) => c.value === '***'), cookies.length + ' 条');

    // ---- 全页截图 / PDF
    const viewport = await service.screenshot({ kind: 'viewport' });
    check('视口截图落盘', fs.existsSync(viewport.path) && viewport.sizeBytes > 0,
      viewport.width + 'x' + viewport.height);
    const full = await service.screenshot({ kind: 'full' });
    check('全页截图高于视口（含滚动区域）', full.height > viewport.height,
      viewport.height + ' -> ' + full.height);
    const pdf = await service.pdf({});
    check('PDF 导出落盘', fs.existsSync(pdf.path) && fs.statSync(pdf.path).size > 0,
      pdf.name + ' ' + pdf.sizeBytes + 'B');

    // ---- 接管：Agent 动作被拒并留痕
    service.setTakeover(page.pageId, true);
    let takeoverErr = null;
    try { await service.click({ target: { ref: goRef } }); } catch (err) { takeoverErr = err; }
    check('接管后 Agent 点击被拒',
      String(takeoverErr && takeoverErr.message).includes('browser_taken_over'),
      String(takeoverErr && takeoverErr.message));
    const summary = service.takeTakeoverSummary(page.pageId);
    check('接管摘要含被暂停动作',
      Boolean(summary && summary.blockedAgentActions.length > 0),
      summary ? summary.blockedAgentActions.length + ' 条' : 'null');

    // ---- 危险协议与过期引用
    let schemeErr = null;
    try { await service.navigate({ pageId: page.pageId, url: 'javascript:alert(1)' }); } catch (err) { schemeErr = err; }
    check('javascript: 导航被拒',
      String(schemeErr && schemeErr.message).includes('browser_blocked_scheme'),
      String(schemeErr && schemeErr.message));
    let dataErr = null;
    try { await service.navigate({ pageId: page.pageId, url: 'data:text/html,<h1>x</h1>' }); } catch (err) { dataErr = err; }
    check('data: 导航被拒',
      String(dataErr && dataErr.message).includes('browser_blocked_scheme'),
      String(dataErr && dataErr.message));

    // 导航后旧 ref 失效（browser_stale_ref）
    await service.navigate({ pageId: page.pageId, url: baseUrl + '/index.html?reload=1' });
    await sleep(400);
    let staleErr = null;
    try { await service.click({ target: { ref: goRef } }); } catch (err) { staleErr = err; }
    check('导航后旧引用失效（browser_stale_ref）',
      String(staleErr && staleErr.message).includes('browser_stale_ref'),
      String(staleErr && staleErr.message));

    // ---- 关闭页签
    await service.closePage(page.pageId);
    check('关闭页签后列表为空', service.listPages().length === 0, '');

    const shot = await win.webContents.capturePage();
    fs.writeFileSync(path.join(evidenceDir, 'browser-service.png'), shot.toPNG());
  } catch (err) {
    check('驱动脚本未抛异常', false, String((err && (err.stack || err.message)) || err));
  } finally {
    clearTimeout(watchdog);
    await service.dispose().catch(() => {});
    server.close();
    writeResults();
    app.exit(0);
  }
}

app.whenReady().then(main).catch((err) => {
  check('启动失败', false, String((err && (err.stack || err.message)) || err));
  writeResults();
  app.exit(1);
});
`,
  'utf8',
);

const env = { ...process.env, JSLL_BSVC_RESULT: resultPath };
for (const key of ['ELECTRON_RUN_AS_NODE', 'JIUSHILILU_DATA_DIR', 'JIUSHILILU_TEST_MODE']) {
  delete env[key];
}

// 直接把驱动脚本作为 Electron 的应用入口：传 rootDir 会让 Electron 去加载真实的
// out/main/index.js（整个桌面应用），验收就永远跑不到驱动逻辑。
const child = spawn(executable, [driver], { cwd: rootDir, env, stdio: 'inherit' });

const timeoutHandle = setTimeout(() => {
  console.error('验收整体超时，强制结束子进程');
  child.kill();
}, 150000);

const exitCode = await new Promise((resolve) => child.on('exit', resolve));
clearTimeout(timeoutHandle);

let failed = 0;
let results = [];
try {
  results = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
} catch {
  console.error(`未拿到驱动结果（exit=${exitCode}）`);
  failed += 1;
}
for (const item of results) {
  if (!item.ok) failed += 1;
  console.log(`${item.ok ? '✓' : '✗'} ${item.name}${item.detail ? ` — ${item.detail}` : ''}`);
}
console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
